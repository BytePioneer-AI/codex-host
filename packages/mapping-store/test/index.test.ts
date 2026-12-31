import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  HARNESS_MODEL_REF_MAX_LENGTH,
  decodeHarnessPluginRoute,
  encodeHarnessPluginRoute,
  groupRoomSchema,
  harnessPluginRouteSchema,
  harnessIdSchema,
  hostThreadIdSchema,
  hostTurnIdSchema,
  nativeCheckpointRefSchema,
  nativeSessionRefSchema,
  nativeTurnRefSchema,
  type HostThreadId,
  type NativeSessionRef,
} from "@codexhost/shared-contracts";
import { afterEach, describe, expect, it } from "vitest";

import {
  MappingStore,
  storedThreadCoreV1Schema,
  storedThreadRecordV1Schema,
  type MappingStoreError,
  type StoredThreadRecordV1,
  type StoredTurnMappingV1,
} from "../src/index.js";
import { estimateTurnMappingsBytes } from "../src/turn-mappings-cache.js";

const temporaryDirectories: string[] = [];

async function temporaryStoreDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-mapping-store-"));
  temporaryDirectories.push(directory);
  return directory;
}

const harnessId = harnessIdSchema.parse("pi");
const threadId = hostThreadIdSchema.parse("thread-1");
const nativeRef = nativeSessionRefSchema.parse({
  harnessId,
  nativeSessionId: "native-session-1",
  locator: { sessionFile: "/synthetic/session.jsonl" },
  formatVersion: 1,
}) as NativeSessionRef;

function mappingForSession(sessionRef: NativeSessionRef, ordinal: number): StoredTurnMappingV1 {
  return {
    hostTurnId: hostTurnIdSchema.parse(`turn-${ordinal}`),
    nativeTurnRef: nativeTurnRefSchema.parse({
      harnessId,
      nativeSessionId: sessionRef.nativeSessionId,
      nativeTurnKey: `native-turn-${ordinal}`,
      formatVersion: 1,
    }),
    nativeCheckpointRef: nativeCheckpointRefSchema.parse({
      harnessId,
      nativeSessionId: sessionRef.nativeSessionId,
      checkpointId: `checkpoint-${ordinal}`,
      formatVersion: 1,
    }),
  };
}

function mapping(ordinal: number): StoredTurnMappingV1 {
  return mappingForSession(nativeRef, ordinal);
}

async function createReady(
  store: MappingStore,
  forkSource?: NonNullable<StoredThreadRecordV1["forkSource"]>,
): Promise<void> {
  await store.createProvisional({
    hostThreadId: threadId,
    createRequestId: "create-1",
    harnessId,
    cwd: "/synthetic",
    title: "External Thread",
    transportModelId: "codexhost/pi-native",
    ephemeral: false,
    historyMode: "legacy",
    ...(forkSource ? { forkSource } : {}),
  });
  await store.commitReady({
    hostThreadId: threadId,
    nativeSessionRef: nativeRef,
    turnMappings: [mapping(1)],
  });
}

async function createProvisional(store: MappingStore, value: string): Promise<HostThreadId> {
  const hostThreadId = hostThreadIdSchema.parse(value);
  await store.createProvisional({
    hostThreadId,
    createRequestId: `create-${value}`,
    harnessId,
    cwd: "/synthetic",
    transportModelId: "codexhost/pi-native",
    ephemeral: false,
    historyMode: "legacy",
  });
  return hostThreadId;
}

async function createReadyThread(store: MappingStore, value: string, title: string) {
  const hostThreadId = hostThreadIdSchema.parse(value);
  await store.createProvisional({
    hostThreadId,
    createRequestId: `create-${value}`,
    harnessId,
    cwd: "/synthetic",
    title,
    transportModelId: "codexhost/pi-native",
    ephemeral: false,
    historyMode: "legacy",
  });
  await store.commitReady({
    hostThreadId,
    nativeSessionRef: nativeSessionRefSchema.parse({
      harnessId,
      nativeSessionId: `native-${value}`,
      locator: { sessionFile: `/synthetic/${value}.jsonl` },
      formatVersion: 1,
    }) as NativeSessionRef,
    turnMappings: [],
  });
  return hostThreadId;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("mapping-store package", () => {
  it("resolves a repeated caller create request to the existing Thread", async () => {
    const directory = await temporaryStoreDirectory();
    const store = new MappingStore({ directory });
    await store.initialize();
    await createReady(store);

    await expect(
      store.createProvisional({
        hostThreadId: hostThreadIdSchema.parse("thread-duplicate"),
        createRequestId: "create-1",
        harnessId,
        cwd: "/another",
        transportModelId: "codexhost/pi-native",
        ephemeral: false,
        historyMode: "legacy",
      }),
    ).resolves.toMatchObject({ hostThreadId: threadId, state: "ready" });
    await expect(store.listThreads()).resolves.toHaveLength(1);
    await store.close();
  });

  it("lists Thread summaries without Turn mappings as independent copies", async () => {
    const directory = await temporaryStoreDirectory();
    const store = new MappingStore({ directory });
    await store.initialize();
    await createReady(store);

    const [full] = await store.listThreads();
    const [summary] = await store.listThreadSummaries();
    if (!full || !summary) throw new Error("expected one stored Thread");
    const { turnMappings, ...expected } = full;
    expect(turnMappings).toHaveLength(1);
    expect(summary).toEqual(expected);
    expect(summary).not.toHaveProperty("turnMappings");

    summary.title = "Changed by caller";
    await expect(store.getThread(threadId)).resolves.toMatchObject({ title: "External Thread" });

    const [readonlyBefore] = await store.listThreadSummaries({ readonly: true });
    expect(readonlyBefore).toEqual(expected);
    expect(Object.isFrozen(readonlyBefore)).toBe(true);
    await store.setTitle(threadId, "Updated title");
    const [readonlyAfter] = await store.listThreadSummaries({ readonly: true });
    expect(readonlyAfter?.title).toBe("Updated title");
    await store.close();
  });

  it("serializes competing Native Session commits across Host Threads", async () => {
    const directory = await temporaryStoreDirectory();
    const firstReadyEntered = Promise.withResolvers<undefined>();
    const releaseFirstReady = Promise.withResolvers<undefined>();
    let readyReplacements = 0;
    const store = new MappingStore({
      directory,
      beforeReplace(record) {
        if (record.state !== "ready") return;
        readyReplacements += 1;
        if (readyReplacements === 1) {
          firstReadyEntered.resolve(undefined);
          return releaseFirstReady.promise;
        }
      },
    });
    await store.initialize();
    const firstId = await createProvisional(store, "thread-native-first");
    const secondId = await createProvisional(store, "thread-native-second");

    const commits = [
      store.commitReady({ hostThreadId: firstId, nativeSessionRef: nativeRef }),
      store.commitReady({ hostThreadId: secondId, nativeSessionRef: nativeRef }),
    ];
    await firstReadyEntered.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    const replacementsBeforeRelease = readyReplacements;
    releaseFirstReady.resolve(undefined);
    const results = await Promise.allSettled(commits);

    expect(replacementsBeforeRelease).toBe(1);
    expect(results.map(({ status }) => status).toSorted()).toEqual(["fulfilled", "rejected"]);
    const fulfilled = results.find((result) => result.status === "fulfilled");
    const rejected = results.find((result) => result.status === "rejected");
    if (
      !fulfilled ||
      fulfilled.status !== "fulfilled" ||
      !rejected ||
      rejected.status !== "rejected"
    ) {
      throw new Error("Expected exactly one successful Native Session commit");
    }
    expect(rejected.reason).toMatchObject({ code: "DUPLICATE_NATIVE_SESSION" });
    const winnerId = fulfilled.value.hostThreadId;
    const loserId = winnerId === firstId ? secondId : firstId;
    const inMemory = await store.listThreads();
    expect(inMemory.filter(({ state }) => state === "ready")).toHaveLength(1);
    expect(inMemory.find(({ hostThreadId }) => hostThreadId === loserId)).toMatchObject({
      state: "creating",
    });
    const persisted = await Promise.all(
      [firstId, secondId].map(
        async (hostThreadId) =>
          JSON.parse(
            await readFile(path.join(directory, "threads", `${hostThreadId}.json`), "utf8"),
          ) as StoredThreadRecordV1,
      ),
    );
    expect(persisted.filter(({ state }) => state === "ready")).toHaveLength(1);
    expect(persisted.find(({ hostThreadId }) => hostThreadId === loserId)).toMatchObject({
      state: "creating",
    });

    await expect(store.removeProvisional(loserId)).resolves.toBeUndefined();
    await store.close();

    const restarted = new MappingStore({ directory });
    await restarted.initialize();
    await expect(restarted.listThreads()).resolves.toEqual([
      expect.objectContaining({ hostThreadId: winnerId, state: "ready" }),
    ]);
    await expect(restarted.getThread(loserId)).resolves.toBeNull();
    await restarted.close();
  });

  it("persists strict identity and Desktop metadata across restart", async () => {
    const directory = await temporaryStoreDirectory();
    const first = new MappingStore({ directory, instanceId: "first" });
    await first.initialize();
    await createReady(first);
    await first.close();

    const second = new MappingStore({ directory, instanceId: "second" });
    await second.initialize();
    await expect(second.getThread(threadId)).resolves.toMatchObject({
      hostThreadId: threadId,
      harnessId,
      state: "ready",
      nativeSessionRef: nativeRef,
      ephemeral: false,
      historyMode: "legacy",
      transportModelId: "codexhost/pi-native",
      turnMappings: [mapping(1)],
    });
    await second.close();
  });

  it("persists Delegation relations separately from Thread and Subagent metadata", async () => {
    const directory = await temporaryStoreDirectory();
    const first = new MappingStore({ directory, instanceId: "delegation-first" });
    await first.initialize();
    await createReady(first);
    const childThreadId = hostThreadIdSchema.parse("thread-child");
    const delegationId = hostThreadIdSchema.parse("delegation-1");
    await first.createDelegation({
      delegationId,
      parentHostThreadId: threadId,
      childHostThreadId: childThreadId,
      sourceHarnessId: harnessId,
      targetHarnessId: harnessIdSchema.parse("claude-code"),
      status: "running",
      requestId: "delegate-request-1",
      taskDigest: "a".repeat(64),
    });
    await first.close();

    const second = new MappingStore({ directory, instanceId: "delegation-second" });
    await second.initialize();
    await expect(second.getDelegation(delegationId)).resolves.toMatchObject({
      parentHostThreadId: threadId,
      childHostThreadId: childThreadId,
      status: "running",
      requestId: "delegate-request-1",
    });
    await expect(second.findDelegationByRequest("delegate-request-1")).resolves.toMatchObject({
      delegationId,
    });
    await expect(second.getThread(threadId)).resolves.not.toHaveProperty("delegation");
    await second.setDelegationStatus(delegationId, "completed");
    await second.setDelegationStatus(delegationId, "running");
    await expect(second.getDelegationByChild(childThreadId)).resolves.toMatchObject({
      status: "completed",
    });
    await second.close();
  });

  it.each([true, false])(
    "keeps retries but not parent links after concurrent detach (finish first: %s)",
    async (finishFirst) => {
      const directory = await temporaryStoreDirectory();
      const store = new MappingStore({ directory });
      await store.initialize();
      const child = hostThreadIdSchema.parse("child");
      const id = hostThreadIdSchema.parse("delegation");
      await store.createDelegation({
        delegationId: id,
        childHostThreadId: child,
        parentHostThreadId: threadId,
        sourceHarnessId: harnessId,
        targetHarnessId: harnessId,
        status: "running",
        requestId: "retry",
        taskDigest: "b".repeat(64),
      });
      const finish = () => store.setDelegationStatus(id, "completed");
      const first = finishFirst ? finish() : store.detachDelegation(id);
      const second = finishFirst ? store.detachDelegation(id) : finish();
      expect(await Promise.all([first, second, store.detachDelegation(id)])).toContain(true);
      expect(await store.detachDelegation(id)).toBe(false);
      await store.close();
      const reopened = new MappingStore({ directory });
      await reopened.initialize();
      expect(await reopened.listDelegations()).toEqual([]);
      expect(await reopened.getDelegationByChild(child)).toBeNull();
      expect(await reopened.findDelegationByRequest("retry")).toMatchObject({
        childHostThreadId: child,
        status: "completed",
        detached: true,
      });
      await reopened.close();
    },
  );

  it("persists manual thread tree placements, prevents cycles across delegations, and cleans up on removal", async () => {
    const directory = await temporaryStoreDirectory();
    const store = new MappingStore({ directory });
    await store.initialize();
    const rootA = hostThreadIdSchema.parse("root-a");
    const rootB = hostThreadIdSchema.parse("root-b");
    const child = hostThreadIdSchema.parse("child-1");
    const grandchild = hostThreadIdSchema.parse("grandchild-1");

    await store.createDelegation({
      delegationId: hostThreadIdSchema.parse("del-1"),
      childHostThreadId: grandchild,
      parentHostThreadId: child,
      sourceHarnessId: harnessId,
      targetHarnessId: harnessId,
      status: "completed",
      taskDigest: "c".repeat(64),
    });

    // Attach standalone child under rootA and verify idempotency.
    await expect(store.setThreadTreePlacement(child, rootA)).resolves.toEqual({
      placed: true,
      previousParentThreadId: null,
    });
    await expect(store.setThreadTreePlacement(child, rootA)).resolves.toEqual({
      placed: false,
      previousParentThreadId: rootA,
    });

    // Self-attach and cycles (including across delegation + placement) are rejected.
    await expect(store.setThreadTreePlacement(rootA, rootA)).rejects.toMatchObject({
      code: "MAPPING_CONFLICT",
    });
    await expect(store.setThreadTreePlacement(rootA, child)).rejects.toMatchObject({
      code: "MAPPING_CONFLICT",
    });
    await expect(store.setThreadTreePlacement(rootA, grandchild)).rejects.toMatchObject({
      code: "MAPPING_CONFLICT",
    });

    // Move child under rootB and verify reload persistence.
    await expect(store.setThreadTreePlacement(child, rootB)).resolves.toEqual({
      placed: true,
      previousParentThreadId: rootA,
    });
    await store.close();

    const reopened = new MappingStore({ directory });
    await reopened.initialize();
    expect(await reopened.getThreadTreePlacement(child)).toMatchObject({
      hostThreadId: child,
      parentThreadId: rootB,
    });

    // Moving delegated grandchild under rootA overrides delegation, then moving back under child clears override.
    await expect(reopened.setThreadTreePlacement(grandchild, rootA)).resolves.toEqual({
      placed: true,
      previousParentThreadId: child,
    });
    await expect(reopened.setThreadTreePlacement(grandchild, child)).resolves.toEqual({
      placed: true,
      previousParentThreadId: rootA,
    });
    expect(await reopened.getThreadTreePlacement(grandchild)).toBeNull();

    // Deleting a parent thread cleans up any placements pointing to it.
    await expect(reopened.removeThreadTreePlacementsForThread(rootB)).resolves.toBe(true);
    expect(await reopened.listThreadTreePlacements()).toEqual([]);
    await reopened.close();
  });

  it("detaches superseded delegations when removing a manual placement would resurrect a cycle", async () => {
    const directory = await temporaryStoreDirectory();
    const store = new MappingStore({ directory });
    await store.initialize();
    const threadA = hostThreadIdSchema.parse("cycle-a");
    const threadB = hostThreadIdSchema.parse("cycle-b");
    const threadC = hostThreadIdSchema.parse("cycle-c");

    // 1. Delegation A -> B, override B -> C, then place A -> B (acyclic: C -> B -> A).
    await store.createDelegation({
      delegationId: hostThreadIdSchema.parse("del-ab"),
      parentHostThreadId: threadA,
      childHostThreadId: threadB,
      sourceHarnessId: harnessId,
      targetHarnessId: harnessId,
      status: "completed",
      taskDigest: "d".repeat(64),
    });
    await store.setThreadTreePlacement(threadB, threadC);
    await store.setThreadTreePlacement(threadA, threadB);

    // Deleting C removes placement B -> C; without detaching superseded delegation A -> B,
    // B -> A and A -> B would form a persistent cycle on reload.
    await expect(store.removeThreadTreePlacementsForThread(threadC)).resolves.toBe(true);
    expect(await store.getDelegationByChild(threadB)).toBeNull();
    expect(await store.listThreadTreePlacements()).toEqual([
      expect.objectContaining({ hostThreadId: threadA, parentThreadId: threadB }),
    ]);

    // 2. Same check for direct removeThreadTreePlacement(child).
    const threadA2 = hostThreadIdSchema.parse("cycle-a2");
    const threadB2 = hostThreadIdSchema.parse("cycle-b2");
    const threadC2 = hostThreadIdSchema.parse("cycle-c2");
    await store.createDelegation({
      delegationId: hostThreadIdSchema.parse("del-a2b2"),
      parentHostThreadId: threadA2,
      childHostThreadId: threadB2,
      sourceHarnessId: harnessId,
      targetHarnessId: harnessId,
      status: "completed",
      taskDigest: "e".repeat(64),
    });
    await store.setThreadTreePlacement(threadB2, threadC2);
    await store.setThreadTreePlacement(threadA2, threadB2);
    await expect(store.removeThreadTreePlacement(threadB2)).resolves.toMatchObject({
      hostThreadId: threadB2,
      parentThreadId: threadC2,
    });
    expect(await store.getDelegationByChild(threadB2)).toBeNull();
    await store.close();

    // Reopening preserves the acyclic effective parent graph.
    const reopened = new MappingStore({ directory });
    await reopened.initialize();
    expect(await reopened.getDelegationByChild(threadB)).toBeNull();
    expect(await reopened.getDelegationByChild(threadB2)).toBeNull();
    expect(await reopened.getThreadTreePlacement(threadA)).toMatchObject({
      hostThreadId: threadA,
      parentThreadId: threadB,
    });
    expect(await reopened.getThreadTreePlacement(threadA2)).toMatchObject({
      hostThreadId: threadA2,
      parentThreadId: threadB2,
    });
    await reopened.close();
  });

  it("ignores legacy thread-tree-placements.json, quarantines corrupt manual parents JSON, and propagates OS I/O errors", async () => {
    const directory = await temporaryStoreDirectory();
    const legacyFile = path.join(directory, "thread-tree-placements.json");
    const legacyPayload = `${JSON.stringify(
      {
        formatVersion: 1,
        placements: [
          {
            hostThreadId: "legacy-child",
            parentThreadId: "legacy-parent",
            placedAt: new Date(0).toISOString(),
          },
        ],
      },
      null,
      2,
    )}\n`;
    await writeFile(legacyFile, legacyPayload, "utf8");

    const store = new MappingStore({ directory });
    await store.initialize();
    expect(await store.listThreadTreePlacements()).toEqual([]);
    expect(await readFile(legacyFile, "utf8")).toBe(legacyPayload);
    await store.close();

    // Corrupt manual parents JSON is quarantined rather than blocking startup.
    const manualParentsFile = path.join(directory, "thread-tree-manual-parents.json");
    await writeFile(manualParentsFile, "{not valid json", "utf8");
    const recovered = new MappingStore({ directory });
    await recovered.initialize();
    expect(await recovered.listThreadTreePlacements()).toEqual([]);
    const quarantineEntries = await readdir(path.join(directory, "quarantine"));
    expect(
      quarantineEntries.some(
        (name) => name.startsWith("thread-tree-manual-parents.json.") && name.endsWith(".invalid"),
      ),
    ).toBe(true);
    await recovered.close();

    // Non-parse OS I/O failure (EISDIR) is NOT silently quarantined and must surface.
    await rm(manualParentsFile, { force: true });
    await mkdir(manualParentsFile);
    const brokenIo = new MappingStore({ directory });
    await expect(brokenIo.initialize()).rejects.toThrow();
    await brokenIo.close();
  });

  it("finds recent implicit Delegation duplicates by parent, target and task digest", async () => {
    const directory = await temporaryStoreDirectory();
    let now = new Date("2026-01-01T00:00:00.000Z");
    const store = new MappingStore({ directory, now: () => now });
    await store.initialize();
    const parentHostThreadId = hostThreadIdSchema.parse("parent-thread");
    const targetHarnessId = harnessIdSchema.parse("claude-code");
    await store.createDelegation({
      delegationId: hostThreadIdSchema.parse("delegation-recent"),
      parentHostThreadId,
      childHostThreadId: hostThreadIdSchema.parse("child-recent"),
      sourceHarnessId: harnessId,
      targetHarnessId,
      taskDigest: "b".repeat(64),
    });

    await expect(
      store.findRecentDelegation({
        parentHostThreadId,
        targetHarnessId,
        taskDigest: "b".repeat(64),
        since: new Date("2025-12-31T23:59:00.000Z"),
      }),
    ).resolves.toMatchObject({ delegationId: "delegation-recent" });
    now = new Date("2026-01-01T01:00:00.000Z");
    await expect(
      store.findRecentDelegation({
        parentHostThreadId,
        targetHarnessId,
        taskDigest: "b".repeat(64),
        since: new Date("2026-01-01T00:30:00.000Z"),
      }),
    ).resolves.toBeNull();
    await store.close();
  });

  it("reparents direct delegations across chained moves and hand-backs, blocks self-loops and cycles, and preserves timestamps across restart", async () => {
    const directory = await temporaryStoreDirectory();
    let now = new Date("2026-01-01T00:00:00.000Z");
    const store = new MappingStore({
      directory,
      instanceId: "reparent-first",
      now: () => now,
    });
    await store.initialize();

    const parentA = hostThreadIdSchema.parse("parent-a");
    const parentB = hostThreadIdSchema.parse("parent-b");
    const parentC = hostThreadIdSchema.parse("parent-c");
    const childDone = hostThreadIdSchema.parse("child-done");
    const childRunning = hostThreadIdSchema.parse("child-running");
    const grandchild = hostThreadIdSchema.parse("grandchild");
    const otherParent = hostThreadIdSchema.parse("other-parent");
    const otherChild = hostThreadIdSchema.parse("other-child");
    const targetHarnessId = harnessIdSchema.parse("claude-code");

    const delDone = await store.createDelegation({
      delegationId: hostThreadIdSchema.parse("del-done"),
      parentHostThreadId: parentA,
      childHostThreadId: childDone,
      sourceHarnessId: harnessId,
      targetHarnessId,
      status: "completed",
      taskDigest: "1".repeat(64),
    });
    now = new Date("2026-01-01T00:01:00.000Z");
    const delRunning = await store.createDelegation({
      delegationId: hostThreadIdSchema.parse("del-running"),
      parentHostThreadId: parentA,
      childHostThreadId: childRunning,
      sourceHarnessId: harnessId,
      targetHarnessId,
      status: "running",
      taskDigest: "2".repeat(64),
    });
    now = new Date("2026-01-01T00:02:00.000Z");
    await store.createDelegation({
      delegationId: hostThreadIdSchema.parse("del-grandchild"),
      parentHostThreadId: childDone,
      childHostThreadId: grandchild,
      sourceHarnessId: harnessId,
      targetHarnessId,
      status: "completed",
      taskDigest: "3".repeat(64),
    });
    await store.createDelegation({
      delegationId: hostThreadIdSchema.parse("del-other"),
      parentHostThreadId: otherParent,
      childHostThreadId: otherChild,
      sourceHarnessId: harnessId,
      targetHarnessId,
      status: "completed",
      taskDigest: "4".repeat(64),
    });

    // Self reparenting is a no-op.
    await expect(store.reparentDelegations(parentA, parentA)).resolves.toEqual([]);

    // A -> B moves direct children (completed + running), preserves createdAt/updatedAt, leaves grandchildren & other trees intact.
    now = new Date("2026-01-01T00:10:00.000Z");
    const movedAB = await store.reparentDelegations(parentA, parentB);
    expect(movedAB.map((r) => r.childHostThreadId).sort()).toEqual([childDone, childRunning]);
    for (const record of movedAB) {
      expect(record.parentHostThreadId).toBe(parentB);
      expect(record.revision).toBe(2);
    }
    const movedDone = movedAB.find((r) => r.childHostThreadId === childDone);
    const movedRunning = movedAB.find((r) => r.childHostThreadId === childRunning);
    expect(movedDone?.createdAt).toBe(delDone.createdAt);
    expect(movedDone?.updatedAt).toBe(delDone.updatedAt);
    expect(movedRunning?.createdAt).toBe(delRunning.createdAt);
    expect(movedRunning?.updatedAt).toBe(delRunning.updatedAt);
    await expect(store.listDelegations(parentA)).resolves.toEqual([]);
    await expect(store.listDelegations(childDone)).resolves.toMatchObject([
      { childHostThreadId: grandchild, parentHostThreadId: childDone, revision: 1 },
    ]);
    await expect(store.listDelegations(otherParent)).resolves.toMatchObject([
      { childHostThreadId: otherChild, parentHostThreadId: otherParent, revision: 1 },
    ]);

    // Chained B -> C and hand-back C -> A follow current owner cleanly without duplicates.
    await store.reparentDelegations(parentB, parentC);
    await expect(store.listDelegations(parentB)).resolves.toEqual([]);
    expect((await store.listDelegations(parentC)).map((r) => r.childHostThreadId).sort()).toEqual([
      childDone,
      childRunning,
    ]);
    await store.reparentDelegations(parentC, parentA);
    await expect(store.listDelegations(parentC)).resolves.toEqual([]);
    expect((await store.listDelegations(parentA)).map((r) => r.childHostThreadId).sort()).toEqual([
      childDone,
      childRunning,
    ]);

    // Multi-hop cycle guard: A -> childDone -> grandchild; reparenting A -> grandchild skips childDone
    // (preventing grandchild -> childDone -> grandchild cycle) while safely moving sibling childRunning.
    const movedToGrandchild = await store.reparentDelegations(parentA, grandchild);
    expect(movedToGrandchild.map((r) => r.childHostThreadId)).toEqual([childRunning]);
    await expect(store.getDelegationByChild(childDone)).resolves.toMatchObject({
      parentHostThreadId: parentA,
    });
    await expect(store.getDelegationByChild(childRunning)).resolves.toMatchObject({
      parentHostThreadId: grandchild,
    });

    // Direct self-loop guard: reparenting A -> childDone skips childDone.
    await expect(store.reparentDelegations(parentA, childDone)).resolves.toEqual([]);
    await expect(store.getDelegationByChild(childDone)).resolves.toMatchObject({
      parentHostThreadId: parentA,
    });

    // Reopen store from disk and verify persisted parent pointers and timestamps.
    await store.close();
    const reopened = new MappingStore({ directory, instanceId: "reparent-second" });
    await reopened.initialize();
    await expect(reopened.getDelegationByChild(childRunning)).resolves.toMatchObject({
      parentHostThreadId: grandchild,
      status: "running",
      createdAt: delRunning.createdAt,
      updatedAt: delRunning.updatedAt,
      revision: 5,
    });
    await expect(reopened.getDelegationByChild(childDone)).resolves.toMatchObject({
      parentHostThreadId: parentA,
      status: "completed",
      createdAt: delDone.createdAt,
      updatedAt: delDone.updatedAt,
      revision: 4,
    });
    await expect(reopened.getDelegationByChild(grandchild)).resolves.toMatchObject({
      parentHostThreadId: childDone,
      revision: 1,
    });
    await reopened.close();
  });

  it("skips detached delegation records in reparent candidate filtering and ancestor traversal", async () => {
    const directory = await temporaryStoreDirectory();
    const store = new MappingStore({ directory, instanceId: "reparent-detached" });
    await store.initialize();
    const root = hostThreadIdSchema.parse("detach-root");
    const liveChild = hostThreadIdSchema.parse("detach-live-child");
    const detachedChild = hostThreadIdSchema.parse("detach-dropped-child");
    const target = hostThreadIdSchema.parse("detach-target");
    const newParent = hostThreadIdSchema.parse("detach-new-parent");

    await store.createDelegation({
      delegationId: hostThreadIdSchema.parse("del-detach-live"),
      parentHostThreadId: root,
      childHostThreadId: liveChild,
      sourceHarnessId: harnessId,
      targetHarnessId: harnessId,
      status: "completed",
      taskDigest: "1".repeat(64),
    });
    await store.createDelegation({
      delegationId: hostThreadIdSchema.parse("del-detach-dropped"),
      parentHostThreadId: root,
      childHostThreadId: detachedChild,
      sourceHarnessId: harnessId,
      targetHarnessId: harnessId,
      status: "completed",
      taskDigest: "2".repeat(64),
    });
    await store.createDelegation({
      delegationId: hostThreadIdSchema.parse("del-detach-bridge"),
      parentHostThreadId: liveChild,
      childHostThreadId: target,
      sourceHarnessId: harnessId,
      targetHarnessId: harnessId,
      status: "completed",
      taskDigest: "3".repeat(64),
    });

    await expect(
      store.detachDelegation(hostThreadIdSchema.parse("del-detach-dropped")),
    ).resolves.toBe(true);
    await expect(
      store.detachDelegation(hostThreadIdSchema.parse("del-detach-bridge")),
    ).resolves.toBe(true);

    // Ancestor traversal stops at detached bridge `del-detach-bridge`, so `liveChild` can move
    // under `target`; detached `del-detach-dropped` is skipped and remains under `root`.
    const movedToTarget = await store.reparentDelegations(root, target);
    expect(movedToTarget.map((r) => r.childHostThreadId)).toEqual([liveChild]);
    await expect(
      store.getDelegationByChild(detachedChild, { includeDetached: true }),
    ).resolves.toMatchObject({ parentHostThreadId: root, detached: true });

    await expect(store.reparentDelegations(root, newParent)).resolves.toEqual([]);
    await expect(
      store.getDelegationByChild(detachedChild, { includeDetached: true }),
    ).resolves.toMatchObject({ parentHostThreadId: root, detached: true });
    await store.close();
  });

  it("serializes concurrent setDelegationStatus and reparentDelegations and isolates partial I/O errors via onError", async () => {
    const directory = await temporaryStoreDirectory();
    const store = new MappingStore({ directory, instanceId: "reparent-concurrent" });
    await store.initialize();

    const parentA = hostThreadIdSchema.parse("parent-conc-a");
    const parentB = hostThreadIdSchema.parse("parent-conc-b");
    const parentC = hostThreadIdSchema.parse("parent-conc-c");
    const del1 = hostThreadIdSchema.parse("del-conc-1");
    const del2 = hostThreadIdSchema.parse("del-conc-2");
    const child1 = hostThreadIdSchema.parse("child-conc-1");
    const child2 = hostThreadIdSchema.parse("child-conc-2");

    await store.createDelegation({
      delegationId: del1,
      parentHostThreadId: parentA,
      childHostThreadId: child1,
      sourceHarnessId: harnessId,
      targetHarnessId: harnessId,
      status: "running",
      taskDigest: "5".repeat(64),
    });
    await store.createDelegation({
      delegationId: del2,
      parentHostThreadId: parentA,
      childHostThreadId: child2,
      sourceHarnessId: harnessId,
      targetHarnessId: harnessId,
      status: "running",
      taskDigest: "6".repeat(64),
    });

    // Race reparent A -> B with completing del1: neither update may clobber the other.
    await Promise.all([
      store.reparentDelegations(parentA, parentB),
      store.setDelegationStatus(del1, "completed"),
    ]);
    await expect(store.getDelegation(del1)).resolves.toMatchObject({
      parentHostThreadId: parentB,
      status: "completed",
      revision: 3,
    });
    await expect(store.getDelegation(del2)).resolves.toMatchObject({
      parentHostThreadId: parentB,
      status: "running",
      revision: 2,
    });

    // Replace del1's file with a directory to force an atomic rename error (EISDIR) on del1 only.
    const blockedPath = path.join(directory, "delegations", `${del1}.json`);
    await rm(blockedPath);
    await mkdir(blockedPath);
    const errors: Array<{ delegationId: HostThreadId; error: unknown }> = [];
    const movedBC = await store.reparentDelegations(parentB, parentC, {
      onError: (error, delegationId) => {
        errors.push({ delegationId, error });
      },
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]?.delegationId).toBe(del1);
    expect(movedBC.map((r) => r.delegationId)).toEqual([del2]);
    // Failed record stays at parentB in memory (matching disk); healthy sibling moved to parentC.
    await expect(store.getDelegation(del1)).resolves.toMatchObject({
      parentHostThreadId: parentB,
      revision: 3,
    });
    await expect(store.getDelegation(del2)).resolves.toMatchObject({
      parentHostThreadId: parentC,
      revision: 3,
    });

    // Without onError, reparentDelegations rejects on I/O failure and recovers the write queue.
    await expect(store.reparentDelegations(parentB, parentC)).rejects.toMatchObject({
      code: "IO_ERROR",
    });
    await rm(blockedPath, { recursive: true, force: true });
    const recovered = await store.reparentDelegations(parentB, parentC);
    expect(recovered.map((r) => r.delegationId)).toEqual([del1]);
    await expect(store.getDelegation(del1)).resolves.toMatchObject({
      parentHostThreadId: parentC,
      revision: 4,
    });

    // close() must wait for a delegation write enqueued while close() is already draining.
    const parentD = hostThreadIdSchema.parse("parent-conc-d");
    const firstMove = store.reparentDelegations(parentC, parentB);
    const closing = store.close();
    let secondCompleted = false;
    const secondMove = store.reparentDelegations(parentB, parentD).then((records) => {
      secondCompleted = true;
      return records;
    });
    await closing;
    expect(secondCompleted).toBe(true);
    await Promise.all([firstMove, secondMove]);

    const reopened = new MappingStore({ directory, instanceId: "reparent-concurrent-reopened" });
    await reopened.initialize();
    await expect(reopened.getDelegation(del1)).resolves.toMatchObject({
      parentHostThreadId: parentD,
      revision: 6,
    });
    await expect(reopened.getDelegation(del2)).resolves.toMatchObject({
      parentHostThreadId: parentD,
      revision: 5,
    });
    await reopened.close();
  });

  it("retains unknown fields but rejects cross-Session Checkpoints", () => {
    const base = {
      formatVersion: 1,
      revision: 1,
      hostThreadId: threadId,
      createRequestId: "create-1",
      harnessId,
      state: "ready",
      nativeSessionRef: nativeRef,
      cwd: "/synthetic",
      title: "External",
      archived: false,
      transportModelId: "codexhost/pi-native",
      ephemeral: false,
      historyMode: "legacy",
      turnMappings: [mapping(1)],
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
    };
    expect(storedThreadRecordV1Schema.parse({ ...base, futureField: "opaque" })).toMatchObject({
      futureField: "opaque",
    });
    expect(
      storedThreadRecordV1Schema.safeParse({
        ...base,
        turnMappings: [
          {
            ...mapping(1),
            nativeCheckpointRef: {
              ...mapping(1).nativeCheckpointRef,
              nativeSessionId: "another-session",
            },
          },
        ],
      }).success,
    ).toBe(false);
  });

  it("rejects conflicting Host and Native Turn mappings without changing state", async () => {
    const directory = await temporaryStoreDirectory();
    const store = new MappingStore({ directory });
    await store.initialize();
    await createReady(store);

    await expect(
      store.upsertTurnMappings(threadId, [
        {
          ...mapping(2),
          hostTurnId: mapping(1).hostTurnId,
        },
      ]),
    ).rejects.toMatchObject({ code: "MAPPING_CONFLICT" });
    await expect(store.getThread(threadId)).resolves.toMatchObject({ turnMappings: [mapping(1)] });
    await store.close();
  });

  it("reconciles middle-inserted Turn mappings in complete Snapshot order", async () => {
    const directory = await temporaryStoreDirectory();
    const first = new MappingStore({ directory });
    await first.initialize();
    await createReady(first);
    await first.upsertTurnMappings(threadId, [mapping(4)]);
    const before = await first.getThread(threadId);

    const ordered = [mapping(1), mapping(2), mapping(3), mapping(4)];
    const reconciled = await first.reconcileTurnMappings(threadId, ordered);
    expect(reconciled.turnMappings).toEqual(ordered);
    expect(reconciled.revision).toBe((before?.revision ?? 0) + 1);

    const repeated = await first.reconcileTurnMappings(threadId, ordered);
    expect(repeated).toEqual(reconciled);
    await first.close();

    let now = new Date("2026-03-01T00:00:00.000Z");
    const second = new MappingStore({ directory, now: () => now });
    await second.initialize();
    await expect(second.getThread(threadId)).resolves.toMatchObject({
      revision: reconciled.revision,
      turnMappings: ordered,
    });

    const dropped = await second.reconcileTurnMappings(threadId, [
      mapping(1),
      mapping(2),
      mapping(4),
    ]);
    expect(dropped.turnMappings).toEqual([mapping(1), mapping(2), mapping(4)]);
    // Removed and reordered Turns are conversation activity.
    expect(dropped.updatedAt).toBe(now.toISOString());
    now = new Date("2026-03-02T00:00:00.000Z");
    const reordered = await second.reconcileTurnMappings(threadId, [
      mapping(1),
      mapping(4),
      mapping(2),
    ]);
    expect(reordered.turnMappings).toEqual([mapping(1), mapping(4), mapping(2)]);
    expect(reordered.updatedAt).toBe(now.toISOString());
    now = new Date("2026-03-03T00:00:00.000Z");
    const nativeCheckpoint = {
      ...mapping(1),
      nativeCheckpointRef: {
        ...mapping(1).nativeCheckpointRef,
        checkpointId: "native-checkpoint",
      },
    } as StoredTurnMappingV1;
    const adopted = await second.reconcileTurnMappings(threadId, [
      nativeCheckpoint,
      mapping(4),
      mapping(2),
    ]);
    expect(adopted.turnMappings[0]).toEqual(nativeCheckpoint);
    // A newer checkpoint for the same Turns, as a Harness upgrade writes, keeps the Thread's place.
    expect(adopted).toMatchObject({
      revision: reordered.revision + 1,
      updatedAt: reordered.updatedAt,
    });

    now = new Date("2026-03-04T00:00:00.000Z");
    const coldRepaired = await second.reconcileTurnMappings(
      threadId,
      [nativeCheckpoint, mapping(4), mapping(2), mapping(3)],
      { preserveUpdatedAt: true },
    );
    expect(coldRepaired).toMatchObject({
      revision: adopted.revision + 1,
      updatedAt: adopted.updatedAt,
      turnMappings: [nativeCheckpoint, mapping(4), mapping(2), mapping(3)],
    });

    await expect(
      second.reconcileTurnMappings(threadId, [
        { ...mapping(1), nativeTurnRef: mapping(4).nativeTurnRef },
        mapping(4),
        mapping(2),
      ]),
    ).rejects.toMatchObject({ code: "MAPPING_CONFLICT" });
    await expect(second.getThread(threadId)).resolves.toEqual(coldRepaired);
    await second.close();
  });

  it("keeps prior mappings when ordered reconciliation replacement fails", async () => {
    const directory = await temporaryStoreDirectory();
    let fail = false;
    const store = new MappingStore({
      directory,
      beforeReplace() {
        if (fail) throw new Error("synthetic reconciliation failure");
      },
    });
    await store.initialize();
    await createReady(store);
    await store.upsertTurnMappings(threadId, [mapping(3)]);
    const before = await store.getThread(threadId);
    fail = true;

    await expect(
      store.reconcileTurnMappings(threadId, [mapping(1), mapping(2), mapping(3)]),
    ).rejects.toMatchObject({ code: "IO_ERROR" });
    await expect(store.getThread(threadId)).resolves.toEqual(before);
    const persisted = JSON.parse(
      await readFile(path.join(directory, "threads", `${threadId}.json`), "utf8"),
    ) as StoredThreadRecordV1;
    expect(persisted.turnMappings).toEqual([mapping(1), mapping(3)]);
    await store.close();
  });

  it("keeps the prior durable and in-memory record when replacement fails", async () => {
    const directory = await temporaryStoreDirectory();
    let fail = false;
    const store = new MappingStore({
      directory,
      beforeReplace() {
        if (fail) throw new Error("synthetic disk failure");
      },
    });
    await store.initialize();
    await createReady(store);
    fail = true;

    await expect(store.setTitle(threadId, "not committed")).rejects.toMatchObject({
      code: "IO_ERROR",
    });
    await expect(store.getThread(threadId)).resolves.toMatchObject({ title: "External Thread" });
    const persisted = JSON.parse(
      await readFile(path.join(directory, "threads", `${threadId}.json`), "utf8"),
    ) as { title: string };
    expect(persisted.title).toBe("External Thread");
    await store.close();
  });

  it("atomically replaces a ready derived Session and keeps the prior record on failure", async () => {
    const directory = await temporaryStoreDirectory();
    let fail = false;
    const store = new MappingStore({
      directory,
      beforeReplace() {
        if (fail) throw new Error("synthetic replacement failure");
      },
    });
    await store.initialize();
    const sourceThreadId = hostThreadIdSchema.parse("source-thread");
    await createReady(store, {
      hostThreadId: sourceThreadId,
      hostTurnId: hostTurnIdSchema.parse("source-turn-3"),
    });
    const before = await store.upsertTurnMappings(threadId, [mapping(2), mapping(3)]);
    const replacementRef = nativeSessionRefSchema.parse({
      harnessId,
      nativeSessionId: "native-session-2",
      locator: { sessionFile: "/synthetic/replacement.jsonl" },
      formatVersion: 1,
    }) as NativeSessionRef;
    const replacementMappings = [
      mappingForSession(replacementRef, 1),
      mappingForSession(replacementRef, 2),
    ];
    const replaced = await store.replaceReadySession({
      hostThreadId: threadId,
      expectedRevision: before.revision,
      expectedNativeSessionRef: nativeRef,
      nativeSessionRef: replacementRef,
      turnMappings: replacementMappings,
      forkSource: {
        hostThreadId: sourceThreadId,
        hostTurnId: hostTurnIdSchema.parse("source-turn-2"),
      },
    });
    expect(replaced).toMatchObject({
      nativeSessionRef: replacementRef,
      turnMappings: replacementMappings,
      forkSource: {
        hostThreadId: sourceThreadId,
        hostTurnId: hostTurnIdSchema.parse("source-turn-2"),
      },
    });

    fail = true;
    const failedRef = nativeSessionRefSchema.parse({
      harnessId,
      nativeSessionId: "native-session-3",
      formatVersion: 1,
    }) as NativeSessionRef;
    await expect(
      store.replaceReadySession({
        hostThreadId: threadId,
        expectedRevision: replaced.revision,
        expectedNativeSessionRef: replacementRef,
        nativeSessionRef: failedRef,
        turnMappings: [mappingForSession(failedRef, 1)],
        forkSource: { hostThreadId: sourceThreadId, hostTurnId: mapping(1).hostTurnId },
      }),
    ).rejects.toMatchObject({ code: "IO_ERROR" });
    await expect(store.getThread(threadId)).resolves.toMatchObject({
      nativeSessionRef: replacementRef,
      turnMappings: replacementMappings,
    });
    await store.close();
  });

  it("atomically replaces the only Turn with an empty ready Session", async () => {
    const directory = await temporaryStoreDirectory();
    const first = new MappingStore({ directory, instanceId: "first" });
    await first.initialize();
    const forkSource = {
      hostThreadId: hostThreadIdSchema.parse("source-thread"),
      hostTurnId: hostTurnIdSchema.parse("source-turn"),
    };
    await createReady(first, forkSource);
    const before = await first.getThread(threadId);
    const replacementRef = nativeSessionRefSchema.parse({
      harnessId,
      nativeSessionId: "native-session-empty",
      locator: { sessionFile: "/synthetic/empty.jsonl" },
      formatVersion: 1,
    }) as NativeSessionRef;

    const replaced = await first.replaceReadySessionAfterLastTurn({
      hostThreadId: threadId,
      expectedRevision: before?.revision ?? 0,
      expectedNativeSessionRef: nativeRef,
      nativeSessionRef: replacementRef,
      turnMappings: [],
    });
    expect(replaced).toMatchObject({
      revision: (before?.revision ?? 0) + 1,
      nativeSessionRef: replacementRef,
      turnMappings: [],
      forkSource,
      title: "External Thread",
      transportModelId: "codexhost/pi-native",
    });
    await first.close();

    const second = new MappingStore({ directory, instanceId: "second" });
    await second.initialize();
    await expect(second.getThread(threadId)).resolves.toEqual(replaced);
    await second.close();
  });

  it("replaces last-Turn mappings on the same Native Session identity", async () => {
    const directory = await temporaryStoreDirectory();
    const store = new MappingStore({ directory });
    await store.initialize();
    await createReady(store);
    await store.upsertTurnMappings(threadId, [mapping(1), mapping(2)]);
    const before = await store.getThread(threadId);

    const replaced = await store.replaceReadySessionAfterLastTurn({
      hostThreadId: threadId,
      expectedRevision: before?.revision ?? 0,
      expectedNativeSessionRef: nativeRef,
      nativeSessionRef: nativeRef,
      turnMappings: [mapping(1)],
    });
    expect(replaced).toMatchObject({
      revision: (before?.revision ?? 0) + 1,
      nativeSessionRef: nativeRef,
      turnMappings: [mapping(1)],
    });
    await store.close();
  });

  it("keeps the latest ready Session authoritative when last-Turn replacement fails", async () => {
    const directory = await temporaryStoreDirectory();
    let fail = false;
    const store = new MappingStore({
      directory,
      beforeReplace() {
        if (fail) throw new Error("synthetic last-Turn replacement failure");
      },
    });
    await store.initialize();
    await createReady(store);
    const before = await store.upsertTurnMappings(threadId, [mapping(2), mapping(3)]);
    const replacementRef = nativeSessionRefSchema.parse({
      harnessId,
      nativeSessionId: "native-session-shorter",
      formatVersion: 1,
    }) as NativeSessionRef;
    const replaced = await store.replaceReadySessionAfterLastTurn({
      hostThreadId: threadId,
      expectedRevision: before.revision,
      expectedNativeSessionRef: nativeRef,
      nativeSessionRef: replacementRef,
      turnMappings: [mappingForSession(replacementRef, 1), mappingForSession(replacementRef, 2)],
    });

    fail = true;
    const failedRef = nativeSessionRefSchema.parse({
      harnessId,
      nativeSessionId: "native-session-failed",
      formatVersion: 1,
    }) as NativeSessionRef;
    await expect(
      store.replaceReadySessionAfterLastTurn({
        hostThreadId: threadId,
        expectedRevision: replaced.revision,
        expectedNativeSessionRef: replacementRef,
        nativeSessionRef: failedRef,
        turnMappings: [mappingForSession(failedRef, 1)],
      }),
    ).rejects.toMatchObject({ code: "IO_ERROR" });
    await expect(store.getThread(threadId)).resolves.toEqual(replaced);
    const persisted = JSON.parse(
      await readFile(path.join(directory, "threads", `${threadId}.json`), "utf8"),
    ) as StoredThreadRecordV1;
    expect(persisted).toEqual(replaced);
    await store.close();
  });

  it("persists the current transport configuration without changing recency", async () => {
    const directory = await temporaryStoreDirectory();
    let now = new Date("2026-01-01T00:00:00.000Z");
    const first = new MappingStore({ directory, now: () => now });
    await first.initialize();
    await createReady(first);
    const before = await first.getThread(threadId);
    if (!before) throw new Error("expected stored Thread");
    const route = harnessPluginRouteSchema.parse({
      harnessId,
      model: { id: "模".repeat(HARNESS_MODEL_REF_MAX_LENGTH), serviceTier: "priority" },
      thinkingOptionId: "high",
      permissionModeId: "acceptEdits",
    });
    const transportModelId = encodeHarnessPluginRoute(route);
    now = new Date("2026-06-01T00:00:00.000Z");
    const updated = await first.setTransportModelId(threadId, transportModelId);
    expect(updated).toMatchObject({
      revision: before.revision + 1,
      transportModelId,
      updatedAt: before.updatedAt,
    });
    await first.close();

    const second = new MappingStore({ directory });
    await second.initialize();
    const stored = await second.getThread(threadId);
    expect(decodeHarnessPluginRoute(stored?.transportModelId)).toEqual(route);
    expect(stored?.updatedAt).toBe(before.updatedAt);
    await second.close();
  });

  it("persists archive state atomically and treats matching state as a no-op", async () => {
    const directory = await temporaryStoreDirectory();
    let replacements = 0;
    const first = new MappingStore({
      directory,
      now: () => new Date("2026-08-01T00:00:00.000Z"),
      beforeReplace() {
        replacements += 1;
      },
    });
    await first.initialize();
    await createReady(first);
    const before = await first.getThread(threadId);
    const archived = await first.setArchived(threadId, true);
    expect(archived).toMatchObject({ archived: true, revision: (before?.revision ?? 0) + 1 });
    const afterChangeReplacements = replacements;
    const unchanged = await first.setArchived(threadId, true);
    expect(unchanged).toEqual(archived);
    expect(replacements).toBe(afterChangeReplacements);
    await first.close();

    const second = new MappingStore({ directory });
    await second.initialize();
    await expect(second.getThread(threadId)).resolves.toMatchObject({ archived: true });
    await second.setArchived(threadId, false);
    await second.close();

    const third = new MappingStore({ directory });
    await third.initialize();
    await expect(third.getThread(threadId)).resolves.toMatchObject({ archived: false });
    await third.close();
  });

  it("patches Thread metadata, clears fields with null, and skips no-op writes", async () => {
    const directory = await temporaryStoreDirectory();
    let replacements = 0;
    const first = new MappingStore({
      directory,
      beforeReplace() {
        replacements += 1;
      },
    });
    await first.initialize();
    await createReady(first);
    await first.updateMetadata(threadId, {
      projectId: "project-a",
      daybreakEnabled: true,
      gitInfo: { branch: "main", sha: "abc123" },
    });
    const patched = await first.updateMetadata(threadId, { gitInfo: { sha: null } });
    expect(patched).toMatchObject({
      projectId: "project-a",
      daybreakEnabled: true,
      gitInfo: { branch: "main" },
    });
    expect(patched.gitInfo).not.toHaveProperty("sha");
    const afterChangeReplacements = replacements;
    await expect(first.updateMetadata(threadId, { projectId: "project-a" })).resolves.toEqual(
      patched,
    );
    expect(replacements).toBe(afterChangeReplacements);
    await first.updateMetadata(threadId, { projectId: null, gitInfo: { branch: null } });
    await first.close();

    const second = new MappingStore({ directory });
    await second.initialize();
    const reloaded = await second.getThread(threadId);
    expect(reloaded).toMatchObject({ daybreakEnabled: true });
    expect(reloaded).not.toHaveProperty("projectId");
    expect(reloaded).not.toHaveProperty("gitInfo");
    await second.close();
  });

  it("applies a native title without changing recency and preserves a concurrent rename", async () => {
    const directory = await temporaryStoreDirectory();
    let now = new Date("2026-01-01T00:00:00.000Z");
    const store = new MappingStore({ directory, now: () => now });
    await store.initialize();
    const id = await createReadyThread(store, "native-title", "");
    now = new Date("2026-02-01T00:00:00.000Z");
    try {
      await expect(
        store.setTitle(id, "First native title", { ifUnnamed: true }),
      ).resolves.toMatchObject({
        title: "First native title",
        updatedAt: "2026-01-01T00:00:00.000Z",
      });

      const [renamed, native] = await Promise.all([
        store.setTitle(id, "User title"),
        store.setTitle(id, "Late native title", { ifUnnamed: true }),
      ]);
      expect(renamed).toMatchObject({ title: "User title", updatedAt: now.toISOString() });
      expect(native).toEqual(renamed);
      await expect(
        store.setTitle(id, "Late delegation title", { expectedTitle: "First native title" }),
      ).resolves.toEqual(renamed);
      await expect(
        store.setTitle(id, "Improved delegation title", { expectedTitle: "User title" }),
      ).resolves.toMatchObject({ title: "Improved delegation title" });
    } finally {
      await store.close();
    }
  });

  it("enforces four-tier title source precedence and preserves legacy compatibility", async () => {
    const directory = await temporaryStoreDirectory();
    const store = new MappingStore({ directory });
    await store.initialize();
    const id = await createReadyThread(store, "title-precedence", "");
    try {
      const fallback = await store.setTitle(id, "Prompt preview", {
        ifUnnamed: true,
        source: "prompt-fallback",
      });
      expect(fallback).toMatchObject({
        title: "Prompt preview",
        titleSource: "prompt-fallback",
        titleIsPromptFallback: true,
      });

      // Another prompt-fallback cannot overwrite prompt-fallback.
      await expect(
        store.setTitle(id, "Second preview", { ifUnnamed: true, source: "prompt-fallback" }),
      ).resolves.toMatchObject({ title: "Prompt preview", titleSource: "prompt-fallback" });

      // Generated title upgrades prompt-fallback and clears legacy flag.
      const generated = await store.setTitle(id, "Auto title", {
        ifUnnamed: true,
        source: "generated",
      });
      expect(generated).toMatchObject({ title: "Auto title", titleSource: "generated" });
      expect(generated.titleIsPromptFallback).toBeUndefined();

      // Generated cannot overwrite generated.
      await expect(
        store.setTitle(id, "Another auto title", { ifUnnamed: true, source: "generated" }),
      ).resolves.toMatchObject({ title: "Auto title", titleSource: "generated" });

      // Native title (e.g. manual /name in external Harness) upgrades generated.
      const native = await store.setTitle(id, "Native title", {
        ifUnnamed: true,
        source: "native",
      });
      expect(native).toMatchObject({ title: "Native title", titleSource: "native" });

      // Generated and prompt-fallback cannot overwrite native; native cannot overwrite native.
      await expect(
        store.setTitle(id, "Late auto", { ifUnnamed: true, source: "generated" }),
      ).resolves.toMatchObject({ title: "Native title", titleSource: "native" });
      await expect(
        store.setTitle(id, "Late native", { ifUnnamed: true, source: "native" }),
      ).resolves.toMatchObject({ title: "Native title", titleSource: "native" });

      // Concurrent user rename beats late automatic title.
      const [renamed, lateAuto] = await Promise.all([
        store.setTitle(id, "User title", { source: "user" }),
        store.setTitle(id, "Race auto", { ifUnnamed: true, source: "generated" }),
      ]);
      expect(renamed).toMatchObject({ title: "User title", titleSource: "user" });
      expect(lateAuto).toEqual(renamed);

      // Native never overwrites user title.
      await expect(
        store.setTitle(id, "Native after user", { ifUnnamed: true, source: "native" }),
      ).resolves.toMatchObject({ title: "User title", titleSource: "user" });

      // Legacy non-empty record without titleSource or titleIsPromptFallback is protected as user.
      const legacyId = await createReadyThread(store, "title-legacy", "Legacy title");
      await expect(
        store.setTitle(legacyId, "Native over legacy", { ifUnnamed: true, source: "native" }),
      ).resolves.toMatchObject({ title: "Legacy title" });
    } finally {
      await store.close();
    }
  });

  it("persists preview separately without renaming or changing recency", async () => {
    const directory = await temporaryStoreDirectory();
    let now = new Date("2026-01-01T00:00:00.000Z");
    const store = new MappingStore({ directory, now: () => now });
    await store.initialize();
    await createReady(store);
    const before = await store.setTitle(threadId, "User title");
    now = new Date("2026-02-01T00:00:00.000Z");
    const saved = await store.updateMetadata(threadId, { preview: "First prompt" });
    expect(saved).toMatchObject({
      preview: "First prompt",
      title: before.title,
      updatedAt: before.updatedAt,
    });
    expect(await store.updateMetadata(threadId, { preview: "First prompt" })).toEqual(saved);
    const core = JSON.parse(
      await readFile(path.join(directory, "threads", `${threadId}.json`), "utf8"),
    );
    expect(storedThreadCoreV1Schema.safeParse(core).success).toBe(true);
    expect(core).not.toHaveProperty("preview");
    await store.close();
    const reopened = new MappingStore({ directory });
    await reopened.initialize();
    try {
      expect(await reopened.getThread(threadId)).toMatchObject({
        title: "User title",
        preview: "First prompt",
      });
      await reopened.updateMetadata(threadId, { preview: "" });
      expect(await reopened.getThread(threadId)).toHaveProperty("preview", "");
      await reopened.updateMetadata(threadId, { preview: null });
      expect(await reopened.getThread(threadId)).not.toHaveProperty("preview");
    } finally {
      await reopened.close();
    }
  });

  it("keeps Thread record files readable by releases without Desktop metadata", async () => {
    const directory = await temporaryStoreDirectory();
    const first = new MappingStore({ directory });
    await first.initialize();
    await createReady(first);
    await first.updateMetadata(threadId, {
      projectId: "project-a",
      daybreakEnabled: true,
      gitInfo: { branch: "main" },
    });
    // A second write makes the backup a post-metadata copy too.
    await first.updateMetadata(threadId, { gitInfo: { sha: "abc123" } });
    await first.close();

    for (const file of ["threads", "backups"].map((name) =>
      path.join(directory, name, `${threadId}.json`),
    )) {
      const onDisk = JSON.parse(await readFile(file, "utf8"));
      expect(storedThreadCoreV1Schema.safeParse(onDisk).success).toBe(true);
      for (const field of ["projectId", "daybreakEnabled", "gitInfo"]) {
        expect(onDisk).not.toHaveProperty(field);
      }
    }

    const second = new MappingStore({ directory });
    await second.initialize();
    await expect(second.getThread(threadId)).resolves.toMatchObject({
      projectId: "project-a",
      daybreakEnabled: true,
      gitInfo: { branch: "main", sha: "abc123" },
    });
    await second.removeThread(threadId);
    await expect(readdir(path.join(directory, "thread-metadata"))).resolves.toEqual([]);
    await second.close();
  });

  it("leaves the record unchanged on disk and in memory when the metadata write fails", async () => {
    const directory = await temporaryStoreDirectory();
    const first = new MappingStore({ directory });
    await first.initialize();
    await createReady(first);
    const before = await first.getThread(threadId);
    const recordFile = path.join(directory, "threads", `${threadId}.json`);
    const onDiskBefore = await readFile(recordFile, "utf8");
    // A non-empty directory at the metadata path makes the atomic rename fail.
    const blocker = path.join(directory, "thread-metadata", `${threadId}.json`);
    await mkdir(blocker);
    await writeFile(path.join(blocker, "block"), "");

    await expect(first.updateMetadata(threadId, { projectId: "project-a" })).rejects.toMatchObject({
      code: "IO_ERROR",
    });
    await expect(first.getThread(threadId)).resolves.toEqual(before);
    await expect(readFile(recordFile, "utf8")).resolves.toBe(onDiskBefore);
    await first.close();

    await rm(blocker, { recursive: true });
    const second = new MappingStore({ directory });
    await second.initialize();
    await expect(second.getThread(threadId)).resolves.toEqual(before);
    await second.close();
  });

  it("moves inline metadata out of the record and drops metadata of removed Threads", async () => {
    const directory = await temporaryStoreDirectory();
    const first = new MappingStore({ directory });
    await first.initialize();
    await createReady(first);
    await first.close();
    const recordFile = path.join(directory, "threads", `${threadId}.json`);
    const inline = { ...JSON.parse(await readFile(recordFile, "utf8")), projectId: "project-a" };
    await writeFile(recordFile, `${JSON.stringify(inline)}\n`);
    // Left behind when an older release removed its Thread.
    await writeFile(
      path.join(directory, "thread-metadata", "thread-gone.json"),
      `${JSON.stringify({ formatVersion: 1, hostThreadId: "thread-gone", projectId: "p" })}\n`,
    );

    const second = new MappingStore({ directory });
    await second.initialize();
    await expect(second.getThread(threadId)).resolves.toMatchObject({ projectId: "project-a" });
    expect(
      storedThreadCoreV1Schema.safeParse(JSON.parse(await readFile(recordFile, "utf8"))).success,
    ).toBe(true);
    await expect(readdir(path.join(directory, "thread-metadata"))).resolves.toEqual([
      `${threadId}.json`,
    ]);
    await second.close();
  });

  it("never persists credentials embedded in a Git origin URL", async () => {
    const store = new MappingStore({ directory: await temporaryStoreDirectory() });
    await store.initialize();
    await createReady(store);
    const origin = async (originUrl: string) =>
      (await store.updateMetadata(threadId, { gitInfo: { originUrl } })).gitInfo?.originUrl;
    await expect(origin("https://ghp_secret@github.com/o/r.git")).resolves.toBe(
      "https://github.com/o/r.git",
    );
    await expect(origin("https://user:pass@example.com/r.git")).resolves.toBe(
      "https://example.com/r.git",
    );
    await expect(origin("ssh://git@github.com/o/r.git")).resolves.toBe(
      "ssh://git@github.com/o/r.git",
    );
    await expect(origin("git@github.com:o/r.git")).resolves.toBe("git@github.com:o/r.git");
    // Values the URL parser rejects must not bypass credential removal.
    await expect(origin("https://user:tok@example.com:bad/r.git")).resolves.toBe(
      "https://example.com:bad/r.git",
    );
    await expect(origin("https://ghp_secret@example.com:bad/r.git")).resolves.toBe(
      "https://example.com:bad/r.git",
    );
    await expect(origin("ssh://git:tok@example.com:bad/r.git")).resolves.toBe(
      "ssh://example.com:bad/r.git",
    );
    await expect(origin("ssh://git@example.com:bad/r.git")).resolves.toBe(
      "ssh://git@example.com:bad/r.git",
    );
    await expect(origin("user:tok@example.com:o/r.git")).resolves.toBe("example.com:o/r.git");
    await store.close();
  });

  it("applies a conditional project clear only while the assignment still matches", async () => {
    const store = new MappingStore({ directory: await temporaryStoreDirectory() });
    await store.initialize();
    await createReady(store);
    await store.updateMetadata(threadId, { projectId: "project-b" });
    await expect(
      store.updateMetadata(threadId, { projectId: null }, { ifProjectId: "project-a" }),
    ).resolves.toMatchObject({ projectId: "project-b" });
    const cleared = await store.updateMetadata(
      threadId,
      { projectId: null },
      { ifProjectId: "project-b" },
    );
    expect(cleared).not.toHaveProperty("projectId");
    await store.close();
  });

  it("updates cwd with an absolute path without bumping updatedAt and rejects relative paths", async () => {
    const store = new MappingStore({ directory: await temporaryStoreDirectory() });
    await store.initialize();
    await createReady(store);
    const before = await store.getThread(threadId);
    const updated = await store.updateMetadata(threadId, { cwd: "/workspace/renamed-project" });
    expect(updated.cwd).toBe("/workspace/renamed-project");
    expect(updated.updatedAt).toBe(before?.updatedAt);
    expect((await store.getThread(threadId))?.cwd).toBe("/workspace/renamed-project");
    await expect(store.updateMetadata(threadId, { cwd: "relative/path" })).rejects.toThrow(
      "External Thread cwd must be an absolute path",
    );
    await expect(
      store.upsertTurnMappings(threadId, [mapping(1)], {
        metadataPatch: { cwd: "/workspace/other", preview: "ignored" } as never,
      }),
    ).rejects.toMatchObject({ code: "INVALID_RECORD" });
    expect((await store.getThread(threadId))?.cwd).toBe("/workspace/renamed-project");
    await store.close();
  });

  it("keeps prior archive state and Revision when archive replacement fails", async () => {
    const directory = await temporaryStoreDirectory();
    let fail = false;
    const store = new MappingStore({
      directory,
      beforeReplace() {
        if (fail) throw new Error("synthetic archive failure");
      },
    });
    await store.initialize();
    await createReady(store);
    const before = await store.getThread(threadId);
    fail = true;
    await expect(store.setArchived(threadId, true)).rejects.toMatchObject({ code: "IO_ERROR" });
    await expect(store.getThread(threadId)).resolves.toEqual(before);
    await store.close();
  });

  it("returns defensive content-free enumeration copies", async () => {
    const directory = await temporaryStoreDirectory();
    const store = new MappingStore({ directory });
    await store.initialize();
    await createReady(store);
    const records = await store.listThreads();
    expect(records).toHaveLength(1);
    expect(JSON.stringify(records)).not.toMatch(
      /"(?:prompt|transcript|toolOutput|diff|usage|cost|context|requestId|refreshCache|apiKey|accessToken)"/iu,
    );
    const returned = records[0];
    if (!returned) throw new Error("Expected one enumerated record");
    returned.title = "mutated caller copy";
    returned.turnMappings.length = 0;
    await expect(store.getThread(threadId)).resolves.toMatchObject({
      title: "External Thread",
      turnMappings: [mapping(1)],
    });
    await store.close();
  });

  it("recovers a malformed primary from the latest valid backup", async () => {
    const directory = await temporaryStoreDirectory();
    const first = new MappingStore({ directory });
    await first.initialize();
    await createReady(first);
    await first.setTitle(threadId, "latest title");
    await first.close();

    await writeFile(path.join(directory, "threads", `${threadId}.json`), "{broken", "utf8");
    const recovered = new MappingStore({ directory });
    await recovered.initialize();
    await expect(recovered.getThread(threadId)).resolves.toMatchObject({
      title: "External Thread",
    });
    await recovered.close();
  });

  it("quarantines Thread metadata with a record whose primary and backup are unreadable", async () => {
    const directory = await temporaryStoreDirectory();
    const first = new MappingStore({ directory });
    await first.initialize();
    await createReady(first);
    await first.updateMetadata(threadId, { projectId: "project-a", daybreakEnabled: true });
    await first.close();
    const metadataPath = path.join(directory, "thread-metadata", `${threadId}.json`);
    const metadataContent = await readFile(metadataPath, "utf8");

    await writeFile(path.join(directory, "threads", `${threadId}.json`), "{broken", "utf8");
    await writeFile(path.join(directory, "backups", `${threadId}.json`), "{broken", "utf8");
    const reopened = new MappingStore({ directory, now: () => new Date(1_700_000_000_000) });
    await reopened.initialize();
    await expect(reopened.getThread(threadId)).resolves.toBeNull();
    await reopened.close();

    await expect(readdir(path.join(directory, "thread-metadata"))).resolves.toEqual([]);
    const quarantined = `${threadId}.json.1700000000000.invalid`;
    await expect(readdir(path.join(directory, "quarantine"))).resolves.toEqual([
      quarantined,
      `${quarantined}.metadata`,
    ]);
    await expect(
      readFile(path.join(directory, "quarantine", `${quarantined}.metadata`), "utf8"),
    ).resolves.toBe(metadataContent);
  });

  it("reloads from disk when retrying after a partially loaded initialization fails", async () => {
    const directory = await temporaryStoreDirectory();
    const first = new MappingStore({ directory });
    await first.initialize();
    await createReady(first);
    await first.updateMetadata(threadId, { projectId: "project-a" });
    const changed = await createReadyThread(first, "thread-changed", "Loaded title");
    const removed = await createReadyThread(first, "thread-removed", "Removed Thread");
    await first.close();
    const primaryPath = path.join(directory, "threads", `${threadId}.json`);
    const primaryContent = await readFile(primaryPath, "utf8");
    const record = JSON.parse(primaryContent) as { createRequestId: string };
    record.createRequestId = `create-${changed}`;
    await writeFile(primaryPath, JSON.stringify(record), "utf8");
    const reopened = new MappingStore({ directory });
    await expect(reopened.initialize()).rejects.toMatchObject({
      code: "DUPLICATE_CREATE_REQUEST",
    });
    await expect(readFile(path.join(directory, "store.lock"))).rejects.toMatchObject({
      code: "ENOENT",
    });

    const changedPath = path.join(directory, "threads", `${changed}.json`);
    const changedRecord = JSON.parse(await readFile(changedPath, "utf8")) as { title: string };
    changedRecord.title = "Title changed on disk";
    await writeFile(changedPath, JSON.stringify(changedRecord), "utf8");
    await rm(path.join(directory, "threads", `${removed}.json`));
    await rm(path.join(directory, "backups", `${removed}.json`), { force: true });
    await writeFile(primaryPath, primaryContent, "utf8");
    await reopened.initialize();
    await expect(reopened.getThread(threadId)).resolves.toMatchObject({ projectId: "project-a" });
    await expect(reopened.getThread(changed)).resolves.toMatchObject({
      title: "Title changed on disk",
    });
    await expect(reopened.getThread(removed)).resolves.toBeNull();
    await reopened.close();
  });

  it("cleans a provisional create without Native identity on restart", async () => {
    const directory = await temporaryStoreDirectory();
    const first = new MappingStore({ directory });
    await first.initialize();
    await first.createProvisional({
      hostThreadId: threadId,
      createRequestId: "provisional",
      harnessId,
      cwd: "/synthetic",
      transportModelId: "codexhost/pi-native",
      ephemeral: false,
      historyMode: "legacy",
      forkSource: {
        hostThreadId: hostThreadIdSchema.parse("source-thread"),
        hostTurnId: hostTurnIdSchema.parse("source-turn"),
      },
    });
    await first.close();

    const second = new MappingStore({ directory });
    await second.initialize();
    await expect(second.getThread(threadId)).resolves.toBeNull();
    await second.close();
  });

  it("retains a roleless creating Thread referenced by an active group member on restart", async () => {
    const directory = await temporaryStoreDirectory();
    const first = new MappingStore({ directory });
    await first.initialize();
    const activeMemberThreadId = hostThreadIdSchema.parse("group-active-creating");
    const mutedMemberThreadId = hostThreadIdSchema.parse("group-muted-creating");
    const createCreating = (id: HostThreadId, requestId: string) =>
      first.createProvisional({
        hostThreadId: id,
        createRequestId: requestId,
        harnessId,
        cwd: "/synthetic",
        transportModelId: "codexhost/pi-native",
        ephemeral: false,
        historyMode: "legacy",
      });
    await createCreating(activeMemberThreadId, "group-active-create");
    await createCreating(mutedMemberThreadId, "group-muted-create");
    await first.saveGroupRoom(
      groupRoomSchema.parse({
        roomId: randomUUID(),
        title: "Active Group",
        defaultCwd: "/synthetic",
        lastSeq: 0,
        rosterVersion: 1,
        humanEpoch: 0,
        relayPaused: false,
        pinned: false,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        members: [
          {
            memberId: randomUUID(),
            threadId: activeMemberThreadId,
            handle: "alpha",
            displayName: "Alpha",
            harnessId,
            status: "active",
            joinedAtSeq: 0,
            lastDeliveredSeq: 0,
            lastRosterVersion: 1,
            createdAt: "2026-01-01T00:00:00.000Z",
          },
          {
            memberId: randomUUID(),
            threadId: mutedMemberThreadId,
            handle: "beta",
            displayName: "Beta",
            harnessId,
            status: "muted",
            joinedAtSeq: 0,
            lastDeliveredSeq: 0,
            lastRosterVersion: 1,
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      }),
    );
    await first.close();

    const second = new MappingStore({ directory });
    await second.initialize();
    await expect(second.getThread(activeMemberThreadId)).resolves.toMatchObject({
      hostThreadId: activeMemberThreadId,
      state: "creating",
    });
    await expect(second.getThread(mutedMemberThreadId)).resolves.toMatchObject({
      hostThreadId: mutedMemberThreadId,
      state: "creating",
    });
    await second.close();
  });

  it("still cleans creating Threads for removed group members and unreferenced orphans on restart", async () => {
    const directory = await temporaryStoreDirectory();
    const first = new MappingStore({ directory });
    await first.initialize();
    const removedMemberThreadId = hostThreadIdSchema.parse("group-removed-creating");
    const orphanThreadId = hostThreadIdSchema.parse("orphan-creating");
    await first.createProvisional({
      hostThreadId: removedMemberThreadId,
      createRequestId: "group-removed-create",
      harnessId,
      cwd: "/synthetic",
      transportModelId: "codexhost/pi-native",
      ephemeral: false,
      historyMode: "legacy",
    });
    await first.createProvisional({
      hostThreadId: orphanThreadId,
      createRequestId: "orphan-create",
      harnessId,
      cwd: "/synthetic",
      transportModelId: "codexhost/pi-native",
      ephemeral: false,
      historyMode: "legacy",
    });
    await first.saveGroupRoom(
      groupRoomSchema.parse({
        roomId: randomUUID(),
        title: "Removed Member Group",
        defaultCwd: "/synthetic",
        lastSeq: 0,
        rosterVersion: 1,
        humanEpoch: 0,
        relayPaused: false,
        pinned: false,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        members: [
          {
            memberId: randomUUID(),
            threadId: removedMemberThreadId,
            handle: "removed-member",
            displayName: "Removed",
            harnessId,
            status: "removed",
            joinedAtSeq: 0,
            lastDeliveredSeq: 0,
            lastRosterVersion: 1,
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      }),
    );
    await first.close();

    const second = new MappingStore({ directory });
    await second.initialize();
    await expect(second.getThread(removedMemberThreadId)).resolves.toBeNull();
    await expect(second.getThread(orphanThreadId)).resolves.toBeNull();
    await second.close();
  });

  it("allows failed Fork commit cleanup while retaining the source", async () => {
    const directory = await temporaryStoreDirectory();
    let failDerivedCommit = false;
    const store = new MappingStore({
      directory,
      beforeReplace(record) {
        if (
          failDerivedCommit &&
          record.hostThreadId === "derived-thread" &&
          record.state === "ready"
        ) {
          throw new Error("synthetic Fork commit failure");
        }
      },
    });
    await store.initialize();
    await createReady(store);
    const derivedId = hostThreadIdSchema.parse("derived-thread");
    await store.createProvisional({
      hostThreadId: derivedId,
      createRequestId: "fork-create",
      harnessId,
      cwd: "/synthetic",
      transportModelId: "codexhost/pi-native",
      ephemeral: false,
      historyMode: "legacy",
      forkSource: { hostThreadId: threadId, hostTurnId: mapping(1).hostTurnId },
    });
    failDerivedCommit = true;
    await expect(
      store.commitReady({
        hostThreadId: derivedId,
        nativeSessionRef: {
          harnessId: nativeRef.harnessId,
          nativeSessionId: "derived-native",
          locator: { sessionFile: "/synthetic/derived.jsonl" },
          formatVersion: 1,
        },
      }),
    ).rejects.toMatchObject({ code: "IO_ERROR" });
    await store.removeProvisional(derivedId);
    await expect(store.getThread(derivedId)).resolves.toBeNull();
    await expect(store.getThread(threadId)).resolves.toMatchObject({ state: "ready" });
    await store.close();
  });

  it("removes a ready Thread and releases its global indexes", async () => {
    const directory = await temporaryStoreDirectory();
    const store = new MappingStore({ directory });
    await store.initialize();
    await createReady(store);

    await store.removeThread(threadId);
    await expect(store.getThread(threadId)).resolves.toBeNull();
    await store.createProvisional({
      hostThreadId: threadId,
      createRequestId: "replacement-create",
      harnessId,
      cwd: "/synthetic",
      transportModelId: "codexhost/pi-native",
      ephemeral: false,
      historyMode: "legacy",
    });
    await store.close();
  });

  it.each(["backups", "thread-metadata"])(
    "preserves a discoverable mapping when deletion of %s fails",
    async (subdirectory) => {
      const directory = await temporaryStoreDirectory();
      const store = new MappingStore({ directory });
      await store.initialize();
      await createReady(store);
      const blockedPath = path.join(directory, subdirectory, `${threadId}.json`);
      await rm(blockedPath, { force: true });
      await mkdir(blockedPath);
      try {
        await expect(store.removeThread(threadId)).rejects.toThrow();
        await expect(store.getThread(threadId)).resolves.toMatchObject({ state: "ready" });
      } finally {
        await store.close();
      }
      await rm(blockedPath, { recursive: true });
      const reopened = new MappingStore({ directory });
      try {
        await reopened.initialize();
        await expect(reopened.getThread(threadId)).resolves.toMatchObject({ state: "ready" });
        await reopened.removeThread(threadId);
        await expect(reopened.getThread(threadId)).resolves.toBeNull();
      } finally {
        await reopened.close();
      }
    },
  );

  it("preserves all metadata when the primary record cannot be deleted", async () => {
    const directory = await temporaryStoreDirectory();
    const store = new MappingStore({ directory });
    await store.initialize();
    await createReady(store);
    await store.updateMetadata(threadId, {
      projectId: "project",
      daybreakEnabled: true,
      gitInfo: { branch: "main" },
    });
    const expected = await store.getThread(threadId);
    const primary = path.join(directory, "threads", `${threadId}.json`);
    const metadata = path.join(directory, "thread-metadata", `${threadId}.json`);
    const content = await readFile(primary, "utf8");
    const metadataContent = await readFile(metadata, "utf8");
    await rm(primary);
    await mkdir(primary);
    try {
      await expect(store.removeThread(threadId)).rejects.toThrow();
      await expect(store.getThread(threadId)).resolves.toEqual(expected);
      await expect(readFile(metadata, "utf8")).resolves.toBe(metadataContent);
    } finally {
      await rm(primary, { recursive: true });
      await writeFile(primary, content);
      await store.close();
    }
    const reopened = new MappingStore({ directory });
    try {
      await reopened.initialize();
      await expect(reopened.getThread(threadId)).resolves.toEqual(expected);
    } finally {
      await reopened.close();
    }
  });

  it("enforces one live writer per directory", async () => {
    const directory = await temporaryStoreDirectory();
    const first = new MappingStore({ directory, instanceId: "first" });
    const second = new MappingStore({ directory, instanceId: "second" });
    await first.initialize();
    try {
      const lockPath = path.join(directory, "store.lock");
      const lock = await readFile(lockPath, "utf8");
      const { startedAt } = JSON.parse(lock) as { startedAt: string };
      await expect(second.initialize()).rejects.toEqual(
        expect.objectContaining<Partial<MappingStoreError>>({
          code: "STORE_LOCKED",
          message: expect.stringContaining(`PID ${process.pid}`),
        }),
      );
      await expect(second.initialize()).rejects.toThrow(startedAt);
      await expect(second.initialize()).rejects.toThrow(directory);
      expect(await readFile(lockPath, "utf8")).toBe(lock);
    } finally {
      await second.close();
      await first.close();
    }
  });

  it("reports a live legacy lock without dumping unrelated lock fields", async () => {
    const directory = await temporaryStoreDirectory();
    const lockPath = path.join(directory, "store.lock");
    const lock = JSON.stringify({ pid: process.pid, instanceId: "legacy", token: "not-for-logs" });
    await writeFile(lockPath, lock);
    const store = new MappingStore({ directory });
    try {
      await expect(store.initialize()).rejects.toThrow(
        `Another codexhost process owns Mapping Store at ${directory} (owner PID ${process.pid}; startedAt: unknown)`,
      );
      expect(await readFile(lockPath, "utf8")).toBe(lock);
    } finally {
      await store.close();
    }
  });

  it("removes lock files left aside by earlier runs", async () => {
    const directory = await temporaryStoreDirectory();
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, "store.lock.stale-1"), "{}\n", "utf8");
    await writeFile(path.join(directory, "store.lock.stale-2"), "{}\n", "utf8");
    // An unparsable lock cannot prove a live owner, so initialization reclaims it.
    await writeFile(path.join(directory, "store.lock"), "not json\n", "utf8");

    const store = new MappingStore({ directory, instanceId: "recovered" });
    await store.initialize();
    expect((await readdir(directory)).filter((name) => name.startsWith("store.lock."))).toEqual([]);
    await store.close();
  });

  it("recovers a Windows lock whose PID was reused by another executable", async () => {
    if (process.platform !== "win32") return;
    const directory = await temporaryStoreDirectory();
    await mkdir(directory, { recursive: true });
    await writeFile(
      path.join(directory, "store.lock"),
      `${JSON.stringify({
        pid: process.pid,
        instanceId: "legacy-owner",
        startedAt: new Date(0).toISOString(),
        executablePath: "C:\\\\Windows\\\\System32\\\\svchost.exe",
        processStartedAt: new Date(0).toISOString(),
      })}\n`,
      "utf8",
    );

    const store = new MappingStore({ directory, instanceId: "recovered" });
    await store.initialize();
    await store.close();
  });

  it("recovers a Windows lock whose PID and executable were both reused", async () => {
    if (process.platform !== "win32") return;
    const directory = await temporaryStoreDirectory();
    await mkdir(directory, { recursive: true });
    await writeFile(
      path.join(directory, "store.lock"),
      `${JSON.stringify({
        pid: process.pid,
        instanceId: "legacy-owner",
        startedAt: new Date(0).toISOString(),
        executablePath: process.execPath,
        processStartedAt: new Date(0).toISOString(),
      })}\n`,
      "utf8",
    );

    const store = new MappingStore({ directory, instanceId: "recovered" });
    await store.initialize();
    await store.close();
  });
});

it("stores latest measurements only in existing metadata without changing identity revision or activity", async () => {
  const directory = await temporaryStoreDirectory();
  const store = new MappingStore({ directory });
  await store.initialize();
  await createReady(store);
  await store.updateMetadata(threadId, { preview: "keep preview", projectId: "project" });
  const before = await store.getThread(threadId);
  const core = await readFile(path.join(directory, "threads", `${threadId}.json`), "utf8");
  const values = {
    outputTokensPerSecond: { version: 4 as const, value: 100, turnId: "turn-1", at: 100 },
    timeToFirstOutputMs: { value: 50, turnId: "turn-1", at: 90 },
    outputTimings: [
      {
        version: 4 as const,
        requestId: "one",
        turnId: "turn-1",
        outputTokens: 100,
        startedAtMs: 1000,
        completedAtMs: 2000,
      },
    ],
  };
  const saved = await store.saveUsageMeasurements(threadId, nativeRef, values);
  expect(saved).toMatchObject({
    revision: before?.revision,
    updatedAt: before?.updatedAt,
    preview: "keep preview",
    usageMeasurements: { values },
  });
  expect(await readFile(path.join(directory, "threads", `${threadId}.json`), "utf8")).toBe(core);
  expect(
    JSON.parse(await readFile(path.join(directory, "thread-metadata", `${threadId}.json`), "utf8")),
  ).toMatchObject({ projectId: "project", usageMeasurements: { values } });
  // Subsequent core writes must keep usageMeasurements out of the core thread file.
  await store.upsertTurnMappings(threadId, [mapping(1)]);
  expect(
    JSON.parse(await readFile(path.join(directory, "threads", `${threadId}.json`), "utf8")),
  ).not.toHaveProperty("usageMeasurements");
  const metadataPath = path.join(directory, "thread-metadata", `${threadId}.json`);
  const stamp = await stat(metadataPath, { bigint: true });
  await store.saveUsageMeasurements(threadId, nativeRef, values);
  expect((await stat(metadataPath, { bigint: true })).mtimeNs).toBe(stamp.mtimeNs);
  expect((await stat(metadataPath, { bigint: true })).ino).toBe(stamp.ino);
  await store.close();
  const reopened = new MappingStore({ directory });
  await reopened.initialize();
  expect((await reopened.getThread(threadId))?.usageMeasurements?.values).toEqual(values);
  const wrong = nativeSessionRefSchema.parse({ ...nativeRef, nativeSessionId: "other" });
  expect(
    (await reopened.saveUsageMeasurements(threadId, wrong, {})).usageMeasurements?.values,
  ).toEqual(values);
  await reopened.reconcileTurnMappings(threadId, []);
  expect(
    (await reopened.saveUsageMeasurements(threadId, nativeRef, values)).usageMeasurements,
  ).toBeUndefined();
  expect((await reopened.getThread(threadId))?.preview).toBe("keep preview");
  await reopened.close();
});

it("filters unretained Turn outputTimings before capping at 256 entries", async () => {
  const directory = await temporaryStoreDirectory();
  const store = new MappingStore({ directory });
  await store.initialize();
  await createReady(store);
  await store.upsertTurnMappings(threadId, [mapping(1), mapping(2)]);
  const retainedTiming = {
    version: 4 as const,
    requestId: "retained-1",
    turnId: "turn-1",
    outputTokens: 50,
    startedAtMs: 1_000,
    completedAtMs: 2_000,
  };
  const priorUnretained = Array.from({ length: 200 }, (_, index) => ({
    version: 4 as const,
    requestId: `prior-stale-${index}`,
    turnId: "turn-2",
    outputTokens: 10,
    startedAtMs: 10_000 + index * 10,
    completedAtMs: 10_005 + index * 10,
  }));
  await store.saveUsageMeasurements(threadId, nativeRef, {
    outputTimings: [retainedTiming, ...priorUnretained],
  });
  // Drop turn-2 so only turn-1 remains retained while prior metadata still holds turn-2 timings.
  await store.reconcileTurnMappings(threadId, [mapping(1)]);
  const incomingUnretained = Array.from({ length: 100 }, (_, index) => ({
    version: 4 as const,
    requestId: `incoming-stale-${index}`,
    turnId: "turn-2",
    outputTokens: 10,
    startedAtMs: 20_000 + index * 10,
    completedAtMs: 20_005 + index * 10,
  }));
  const saved = await store.saveUsageMeasurements(threadId, nativeRef, {
    outputTimings: incomingUnretained,
  });
  expect(saved.usageMeasurements?.values.outputTimings).toEqual([retainedTiming]);
  await store.close();
});

it("does not discard organization metadata when optional usage cache is invalid", async () => {
  const directory = await temporaryStoreDirectory();
  const first = new MappingStore({ directory });
  await first.initialize();
  await createReady(first);
  await first.updateMetadata(threadId, { preview: "keep", projectId: "project" });
  await first.close();
  const file = path.join(directory, "thread-metadata", `${threadId}.json`);
  const metadata = JSON.parse(await readFile(file, "utf8"));
  metadata.usageMeasurements = {
    nativeSessionRef: nativeRef,
    values: { timeToFirstOutputMs: { value: -1, turnId: "turn-1", at: 1 } },
  };
  await writeFile(file, JSON.stringify(metadata));
  const reopened = new MappingStore({ directory });
  await reopened.initialize();
  const record = await reopened.getThread(threadId);
  expect(record).toMatchObject({ preview: "keep", projectId: "project" });
  expect(record?.usageMeasurements).toBeUndefined();
  await reopened.close();
});

it("caches official role snapshots in memory and batches turn completion persistence atomically", async () => {
  const directory = await temporaryStoreDirectory();
  let coreReplaceCount = 0;
  const store = new MappingStore({
    directory,
    beforeReplace() {
      coreReplaceCount += 1;
    },
  });
  await store.initialize();

  // Official role snapshots stay cached in memory without re-reading disk after initialize/save.
  const officialId = hostThreadIdSchema.parse("official-role-cached");
  const roleSnapshot = {
    slug: "architect",
    name: "Architect",
    avatar: "builtin:pm-otter" as const,
    accentColor: "aqua" as const,
  };
  await store.saveOfficialRoleSnapshot(officialId, roleSnapshot);
  // Remove the underlying file behind the store's back to prove reads are served from memory.
  await rm(path.join(directory, "official-role-snapshots", `${officialId}.json`));
  await expect(store.getOfficialRoleSnapshot(officialId)).resolves.toEqual(roleSnapshot);
  await expect(store.listOfficialRoleSnapshots()).resolves.toEqual(
    new Map([[officialId, roleSnapshot]]),
  );
  await store.removeOfficialRoleSnapshot(officialId);
  await expect(store.getOfficialRoleSnapshot(officialId)).resolves.toBeNull();

  // Batched upsertTurnMappings writes core record once + metadata sidecar once.
  await createReady(store);
  const before = await store.getThread(threadId);
  const replacesBeforeBatch = coreReplaceCount;
  const turnMapping = mapping(1);
  const updated = await store.upsertTurnMappings(threadId, [turnMapping], {
    turnTimes: {
      [turnMapping.hostTurnId]: { startedAtMs: 1_000, completedAtMs: 2_500 },
    },
    usageMeasurements: {
      expectedNativeSessionRef: nativeRef,
      values: {
        outputTokensPerSecond: { version: 4 as const, value: 100, turnId: "turn-1", at: 100 },
      },
    },
    metadataPatch: { preview: "Batched preview" },
  });
  expect(updated.preview).toBe("Batched preview");
  expect(updated.turnMappings).toHaveLength(1);
  expect(updated.revision).toBe((before?.revision ?? 0) + 1);
  // 1 atomic core write for the entire batched turn completion.
  expect(coreReplaceCount - replacesBeforeBatch).toBe(1);

  // Reopen from disk to confirm every batched field survived persistence.
  await store.close();
  const reopened = new MappingStore({ directory });
  await reopened.initialize();
  const reloaded = await reopened.getThread(threadId);
  expect(reloaded?.preview).toBe("Batched preview");
  expect(reloaded?.turnMappings).toHaveLength(1);
  expect(reloaded?.turnTimes).toEqual({
    [turnMapping.hostTurnId]: { startedAtMs: 1_000, completedAtMs: 2_500 },
  });
  expect(reloaded?.usageMeasurements?.values.outputTokensPerSecond?.value).toBe(100);
  await reopened.close();
});

it("persists, deduplicates, forward-parses, and invalidates optional usageSnapshot sidecar state", async () => {
  const directory = await temporaryStoreDirectory();
  const store = new MappingStore({ directory });
  await store.initialize();
  await createReady(store);
  await store.updateMetadata(threadId, { preview: "keep preview", projectId: "project" });
  const turn1 = mapping(1);
  const turn2 = mapping(2);
  await store.upsertTurnMappings(threadId, [turn1, turn2]);
  const before = await store.getThread(threadId);
  const corePath = path.join(directory, "threads", `${threadId}.json`);
  const metadataPath = path.join(directory, "thread-metadata", `${threadId}.json`);
  const coreBefore = await readFile(corePath, "utf8");

  const values = {
    inputTokens: 12_000,
    cachedInputTokens: 9_000,
    outputTokens: 1_500,
    totalTokens: 13_500,
    totalCostUsd: 0.42,
    costSource: "publicPrice" as const,
    unpricedModels: ["custom-model"],
    contextUsedTokens: 45_000,
    contextWindowTokens: 200_000,
    contextUsagePercent: 22.5,
    sessionCacheHitRatePercent: 75,
  };
  const saved = await store.saveUsageSnapshot(threadId, nativeRef, values);
  expect(saved).toMatchObject({
    revision: before?.revision,
    updatedAt: before?.updatedAt,
    preview: "keep preview",
    usageSnapshot: {
      nativeSessionRef: nativeRef,
      lastHostTurnId: turn2.hostTurnId,
      turnCount: 2,
      values,
    },
  });
  expect(await readFile(corePath, "utf8")).toBe(coreBefore);
  expect(JSON.parse(await readFile(metadataPath, "utf8"))).toMatchObject({
    projectId: "project",
    usageSnapshot: {
      nativeSessionRef: nativeRef,
      lastHostTurnId: turn2.hostTurnId,
      turnCount: 2,
      values,
    },
  });

  // Identical values must not rewrite the metadata file.
  const stamp = await stat(metadataPath, { bigint: true });
  await store.saveUsageSnapshot(threadId, nativeRef, values);
  expect((await stat(metadataPath, { bigint: true })).mtimeNs).toBe(stamp.mtimeNs);
  expect((await stat(metadataPath, { bigint: true })).ino).toBe(stamp.ino);

  // Mismatched nativeSessionRef must be ignored.
  const wrongRef = nativeSessionRefSchema.parse({ ...nativeRef, nativeSessionId: "other" });
  expect((await store.saveUsageSnapshot(threadId, wrongRef, null)).usageSnapshot?.values).toEqual(
    values,
  );

  // Forward-compatible parsing: extra future fields inside usageSnapshot & values are tolerated.
  await store.close();
  const rawMeta = JSON.parse(await readFile(metadataPath, "utf8"));
  rawMeta.usageSnapshot.futureEnvelopeField = "ignored-by-older-reader";
  rawMeta.usageSnapshot.values.futureMetric = 999;
  await writeFile(metadataPath, JSON.stringify(rawMeta));
  const reopened = new MappingStore({ directory });
  await reopened.initialize();
  expect((await reopened.getThread(threadId))?.usageSnapshot?.values).toEqual(values);

  // In-place last-turn rollback (same nativeSessionRef) clears stale usageSnapshot.
  const current = await reopened.getThread(threadId);
  if (!current) throw new Error("Missing thread");
  const rolledBack = await reopened.replaceReadySessionAfterLastTurn({
    hostThreadId: threadId,
    expectedRevision: current.revision,
    expectedNativeSessionRef: nativeRef,
    nativeSessionRef: nativeRef,
    turnMappings: [turn1],
  });
  expect(rolledBack.usageSnapshot).toBeUndefined();
  expect(JSON.parse(await readFile(metadataPath, "utf8"))).not.toHaveProperty("usageSnapshot");
  expect(JSON.parse(await readFile(corePath, "utf8"))).not.toHaveProperty("usageSnapshot");

  // Delayed save carrying the pre-rollback boundary must be rejected even on the same nativeSessionRef,
  // and must remain rejected after a new turn restores the same turn count with a different turn ID.
  const staleAfterRollback = await reopened.saveUsageSnapshot(threadId, nativeRef, values, {
    turnCount: 2,
    lastHostTurnId: turn2.hostTurnId,
  });
  expect(staleAfterRollback.usageSnapshot).toBeUndefined();
  const turn3 = mapping(3);
  await reopened.upsertTurnMappings(threadId, [turn3]);
  const staleAfterNewTurn = await reopened.saveUsageSnapshot(threadId, nativeRef, values, {
    turnCount: 2,
    lastHostTurnId: turn2.hostTurnId,
  });
  expect(staleAfterNewTurn.usageSnapshot).toBeUndefined();
  expect(JSON.parse(await readFile(metadataPath, "utf8"))).not.toHaveProperty("usageSnapshot");
  // Roll back turn3 to return to [turn1] before continuing.
  const currentBeforeTrim = await reopened.getThread(threadId);
  if (!currentBeforeTrim) throw new Error("Missing thread");
  await reopened.replaceReadySessionAfterLastTurn({
    hostThreadId: threadId,
    expectedRevision: currentBeforeTrim.revision,
    expectedNativeSessionRef: nativeRef,
    nativeSessionRef: nativeRef,
    turnMappings: [turn1],
  });

  // Re-save on 1 turn, then shrink turnMappings via reconcileTurnMappings -> clears usageSnapshot.
  await reopened.saveUsageSnapshot(threadId, nativeRef, values);
  expect((await reopened.getThread(threadId))?.usageSnapshot?.turnCount).toBe(1);
  const reconciled = await reopened.reconcileTurnMappings(threadId, []);
  expect(reconciled.usageSnapshot).toBeUndefined();
  expect(reconciled.preview).toBe("keep preview");

  // Corrupt usageSnapshot degrades to undefined without losing organization metadata.
  await reopened.close();
  const corruptMeta = JSON.parse(await readFile(metadataPath, "utf8"));
  corruptMeta.usageSnapshot = {
    nativeSessionRef: nativeRef,
    values: { contextUsedTokens: 100 }, // missing contextWindowTokens
  };
  await writeFile(metadataPath, JSON.stringify(corruptMeta));
  const afterCorrupt = new MappingStore({ directory });
  await afterCorrupt.initialize();
  const recordAfterCorrupt = await afterCorrupt.getThread(threadId);
  expect(recordAfterCorrupt).toMatchObject({ preview: "keep preview", projectId: "project" });
  expect(recordAfterCorrupt?.usageSnapshot).toBeUndefined();

  // Legacy record without usageSnapshot loads cleanly.
  await afterCorrupt.close();
  const legacyMeta = JSON.parse(await readFile(metadataPath, "utf8"));
  delete legacyMeta.usageSnapshot;
  await writeFile(metadataPath, JSON.stringify(legacyMeta));
  const legacyStore = new MappingStore({ directory });
  await legacyStore.initialize();
  const legacyRecord = await legacyStore.getThread(threadId);
  expect(legacyRecord).toMatchObject({ preview: "keep preview", projectId: "project" });
  expect(legacyRecord?.usageSnapshot).toBeUndefined();
  await legacyStore.close();
});

describe("turnMappingsCache byte budget", () => {
  async function createThreadWithMappings(
    store: MappingStore,
    id: HostThreadId,
    sessionOrdinal: number,
    turnMappings: StoredTurnMappingV1[],
  ) {
    const sessionRef = nativeSessionRefSchema.parse({
      harnessId,
      nativeSessionId: `native-cache-session-${sessionOrdinal}`,
      formatVersion: 1,
    }) as NativeSessionRef;
    await store.createProvisional({
      hostThreadId: id,
      createRequestId: `create-${id}`,
      harnessId,
      cwd: "/synthetic",
      title: `Thread ${id}`,
      transportModelId: "codexhost/pi-native",
      ephemeral: false,
      historyMode: "legacy",
    });
    await store.commitReady({
      hostThreadId: id,
      nativeSessionRef: sessionRef,
      turnMappings,
    });
    return sessionRef;
  }

  function makeMappings(
    sessionOrdinal: number,
    count: number,
    locatorPayload?: string,
  ): StoredTurnMappingV1[] {
    const sessionId = `native-cache-session-${sessionOrdinal}`;
    return Array.from({ length: count }, (_, index) => {
      const ordinal = index + 1;
      return {
        hostTurnId: hostTurnIdSchema.parse(`turn-s${sessionOrdinal}-${ordinal}`),
        nativeTurnRef: nativeTurnRefSchema.parse({
          harnessId,
          nativeSessionId: sessionId,
          nativeTurnKey: `native-turn-${sessionOrdinal}-${ordinal}`,
          formatVersion: 1,
        }),
        nativeCheckpointRef: nativeCheckpointRefSchema.parse({
          harnessId,
          nativeSessionId: sessionId,
          checkpointId: `cp-${sessionOrdinal}-${ordinal}`,
          ...(locatorPayload !== undefined ? { locator: { blob: locatorPayload } } : {}),
          formatVersion: 1,
        }),
      };
    });
  }

  it("evicts least-recently-used entries by total byte budget while getThread refreshes LRU order", async () => {
    const directory = await temporaryStoreDirectory();
    const t1 = hostThreadIdSchema.parse("cache-lru-1");
    const t2 = hostThreadIdSchema.parse("cache-lru-2");
    const t3 = hostThreadIdSchema.parse("cache-lru-3");
    const m1 = makeMappings(1, 3);
    const m2 = makeMappings(2, 4);
    const m3 = makeMappings(3, 2);
    const bytes1 = estimateTurnMappingsBytes(t1, m1);
    const bytes2 = estimateTurnMappingsBytes(t2, m2);
    const bytes3 = estimateTurnMappingsBytes(t3, m3);

    const store = new MappingStore({
      directory,
      turnMappingsCache: {
        maxBytes: bytes1 + bytes2 + 32,
        maxEntryBytes: bytes2 + 64,
      },
    });
    await store.initialize();
    try {
      await createThreadWithMappings(store, t1, 1, m1);
      await createThreadWithMappings(store, t2, 2, m2);
      expect(store.turnMappingsCacheStats).toEqual({ size: 2, totalBytes: bytes1 + bytes2 });

      // Touch t1 via getThread so t2 becomes the LRU candidate.
      expect((await store.getThread(t1))?.turnMappings).toEqual(m1);
      expect(store.turnMappingsCacheStats).toEqual({ size: 2, totalBytes: bytes1 + bytes2 });

      // Writing t3 exceeds maxBytes and evicts t2 while keeping touched t1 and t3.
      await createThreadWithMappings(store, t3, 3, m3);
      expect(store.turnMappingsCacheStats).toEqual({ size: 2, totalBytes: bytes1 + bytes3 });

      // Evicted t2 still loads transparently from disk and re-caches by evicting t1.
      expect((await store.getThread(t2))?.turnMappings).toEqual(m2);
      expect(store.turnMappingsCacheStats).toEqual({ size: 2, totalBytes: bytes3 + bytes2 });
    } finally {
      await store.close();
    }
  });

  it("skips oversized entries, keeps disk reads intact, and synchronizes bytes on overwrite, clear-to-empty, delete, and close", async () => {
    const directory = await temporaryStoreDirectory();
    const t1 = hostThreadIdSchema.parse("cache-cap-1");
    const t2 = hostThreadIdSchema.parse("cache-cap-2");
    const small1 = makeMappings(10, 1);
    const small2 = makeMappings(20, 1);
    const grown2 = makeMappings(20, 2);
    const oversizedExtra: StoredTurnMappingV1 = {
      hostTurnId: hostTurnIdSchema.parse("turn-s10-oversized"),
      nativeTurnRef: nativeTurnRefSchema.parse({
        harnessId,
        nativeSessionId: "native-cache-session-10",
        nativeTurnKey: "native-turn-10-oversized",
        formatVersion: 1,
      }),
      nativeCheckpointRef: nativeCheckpointRefSchema.parse({
        harnessId,
        nativeSessionId: "native-cache-session-10",
        checkpointId: "cp-10-oversized",
        locator: { blob: "x".repeat(2_000) },
        formatVersion: 1,
      }),
    };

    const bytesSmall1 = estimateTurnMappingsBytes(t1, small1);
    const bytesSmall2 = estimateTurnMappingsBytes(t2, small2);
    const bytesGrown2 = estimateTurnMappingsBytes(t2, grown2);

    const store = new MappingStore({
      directory,
      turnMappingsCache: {
        maxBytes: bytesGrown2 * 4,
        maxEntryBytes: bytesGrown2 + 128,
      },
    });
    await store.initialize();
    try {
      await createThreadWithMappings(store, t1, 10, small1);
      await createThreadWithMappings(store, t2, 20, small2);
      expect(store.turnMappingsCacheStats).toEqual({
        size: 2,
        totalBytes: bytesSmall1 + bytesSmall2,
      });

      // Overwriting t1 with an oversized entry drops t1's stale cache entry without evicting t2.
      await store.upsertTurnMappings(t1, [oversizedExtra]);
      expect(store.turnMappingsCacheStats).toEqual({ size: 1, totalBytes: bytesSmall2 });

      // Oversized t1 still reads full turnMappings from disk without entering the cache.
      expect((await store.getThread(t1))?.turnMappings).toEqual([...small1, oversizedExtra]);
      expect(store.turnMappingsCacheStats).toEqual({ size: 1, totalBytes: bytesSmall2 });

      // Overwriting t2 updates cached bytes cleanly with no drift.
      await store.upsertTurnMappings(t2, [grown2[1]!]);
      expect(store.turnMappingsCacheStats).toEqual({ size: 1, totalBytes: bytesGrown2 });

      // Reconciling t2 down to empty mappings clears its cache entry and bytes.
      await store.reconcileTurnMappings(t2, []);
      expect(store.turnMappingsCacheStats).toEqual({ size: 0, totalBytes: 0 });

      // Re-populating and deleting a thread deducts exact bytes; close() clears remaining bytes.
      await store.upsertTurnMappings(t2, small2);
      expect(store.turnMappingsCacheStats).toEqual({ size: 1, totalBytes: bytesSmall2 });
      const t3 = hostThreadIdSchema.parse("cache-cap-3");
      const small3 = makeMappings(30, 1);
      const bytesSmall3 = estimateTurnMappingsBytes(t3, small3);
      await createThreadWithMappings(store, t3, 30, small3);
      expect(store.turnMappingsCacheStats).toEqual({
        size: 2,
        totalBytes: bytesSmall2 + bytesSmall3,
      });

      await store.removeThread(t2);
      expect(store.turnMappingsCacheStats).toEqual({ size: 1, totalBytes: bytesSmall3 });

      await store.close();
      expect(store.turnMappingsCacheStats).toEqual({ size: 0, totalBytes: 0 });
    } finally {
      await store.close();
    }
  });
});
