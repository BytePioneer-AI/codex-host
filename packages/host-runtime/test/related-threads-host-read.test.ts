import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { HostThreadSnapshot, OpenSessionInput } from "@codexhost/harness-adapter";
import { FakeHarnessAdapter, FakeHarnessSession } from "@codexhost/harness-adapter/testing";
import { MappingStore } from "@codexhost/mapping-store";
import type { JsonObject } from "@codexhost/protocol-core";
import {
  RELATED_THREADS_HOST_READ_METHOD,
  harnessIdSchema,
  hostItemIdSchema,
  hostThreadIdSchema,
  type NativeSessionRef,
} from "@codexhost/shared-contracts";
import { describe, expect, it, vi } from "vitest";
import {
  closeFixture,
  createFixture,
  messageParams,
  method,
  requestId,
  startExternalThread,
  stopFixture,
  turnEvent,
  writeRequest,
} from "./app-server-host-fixture.js";

type Fixture = ReturnType<typeof createFixture>;

async function call(
  fixture: Fixture,
  id: number,
  method: string,
  params: JsonObject,
): Promise<JsonObject> {
  writeRequest(fixture.desktopInput, { id, method, params });
  return fixture.collector.waitFor((message) => requestId(message, id));
}

async function runTurn(
  fixture: Fixture,
  rpcId: number,
  threadId: string,
  session: FakeHarnessSession,
  userText: string,
  replyText: string,
  beforeReply?: () => void,
): Promise<string> {
  const started = await call(fixture, rpcId, "turn/start", {
    threadId,
    input: [{ type: "text", text: userText }],
  });
  const turnId = ((started.result as JsonObject).turn as JsonObject).id as string;
  await fixture.collector.waitFor((message) => turnEvent(message, "turn/started", turnId));
  beforeReply?.();
  session.appendText(replyText);
  session.succeedTurn();
  await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));
  return turnId;
}

class ResumeOnlyAdapter extends FakeHarnessAdapter {
  constructor(private readonly saved: ReadonlyMap<string, HostThreadSnapshot>) {
    super(harnessIdSchema.parse("pi"));
    // Explicitly omit `readSnapshot` (like production Kimi adapter) so cold read cannot read statically.
    Object.defineProperty(this, "readSnapshot", { value: undefined, configurable: true });
  }

  override async open(input: OpenSessionInput) {
    const snapshot = input.kind === "resume" && this.saved.get(input.nativeRef.nativeSessionId);
    if (input.kind !== "resume" || !snapshot) return super.open(input);
    const session = new FakeHarnessSession(
      this.harnessId,
      this.catalog,
      input.model,
      input.nativeRef,
      snapshot,
    );
    this.sessions.push(session);
    return { ok: true as const, value: session };
  }
}

class SnapshotCapableAdapter extends FakeHarnessAdapter {
  constructor(private readonly saved: ReadonlyMap<string, HostThreadSnapshot>) {
    super(harnessIdSchema.parse("pi"));
    this.readSnapshot = async (input: { nativeRef: NativeSessionRef; cwd: string }) => {
      const snapshot = this.saved.get(input.nativeRef.nativeSessionId);
      if (!snapshot) {
        return {
          ok: false as const,
          error: { code: "unsupported" as const, message: "missing", retryable: false },
        };
      }
      return { ok: true as const, value: snapshot };
    };
  }

  override async open(input: OpenSessionInput) {
    const snapshot = input.kind === "resume" && this.saved.get(input.nativeRef.nativeSessionId);
    if (input.kind !== "resume" || !snapshot) return super.open(input);
    const session = new FakeHarnessSession(
      this.harnessId,
      this.catalog,
      input.model,
      input.nativeRef,
      snapshot,
    );
    this.sessions.push(session);
    return { ok: true as const, value: session };
  }
}

describe("Related Threads Host Read-Only RPC", () => {
  it("reads a newly materialized completed subagent through hostRead before any ordinary child read", async () => {
    const readSnapshot = vi.fn(async ({ parent }: { parent: NativeSessionRef }) => ({
      ok: true as const,
      value: {
        observedSubagentModel: "fixture-child-model",
        turns: [
          {
            nativeTurnRef: {
              harnessId: parent.harnessId,
              nativeSessionId: parent.nativeSessionId,
              nativeTurnKey: "child-turn",
              formatVersion: 1,
            },
            input: [{ type: "text", text: "Child task" }],
            items: [
              {
                item: {
                  type: "agentMessage",
                  itemId: hostItemIdSchema.parse("child-answer"),
                  text: "Child result",
                },
                outcome: { status: "succeeded" },
              },
              {
                item: {
                  type: "subagentDelegation",
                  itemId: hostItemIdSchema.parse("child-spawn"),
                  operation: "spawn",
                  prompt: "Nested task",
                  subagents: [
                    {
                      subagentId: "nested-call",
                      nativeSubagentId: "native-grandchild",
                      description: "Nested worker",
                      background: false,
                      status: "completed",
                    },
                  ],
                },
                outcome: { status: "succeeded" },
              },
            ],
            outcome: { status: "succeeded" },
          },
        ],
      } satisfies HostThreadSnapshot,
    }));
    const adapter = Object.assign(new FakeHarnessAdapter(harnessIdSchema.parse("pi")), {
      subagents: { supportsAvailableOnly: true as const, readSnapshot },
    });
    const fixture = createFixture({ externalAdapters: new Map([["pi", adapter]]) });
    try {
      const parentId = await startExternalThread(fixture, "codexhost/pi-native", 1);
      const started = await call(fixture, 2, "turn/start", {
        threadId: parentId,
        input: [{ type: "text", text: "Delegate one task" }],
      });
      const turnId = ((started.result as JsonObject).turn as JsonObject).id as string;
      await fixture.collector.waitFor((event) => turnEvent(event, "turn/started", turnId));
      const session = adapter.sessions[0]!;
      const childItem = session.startSubagentDelegation({
        subagentId: "native-call",
        nativeSubagentId: "native-child",
        description: "Completed worker",
        background: false,
        status: "completed",
      });
      session.completeItem(childItem, { status: "succeeded" });
      session.succeedTurn();
      const childStarted = await fixture.collector.waitFor(
        (event) =>
          method(event, "thread/started") &&
          (messageParams(event).thread as JsonObject | undefined)?.parentThreadId === parentId,
      );
      const childId = hostThreadIdSchema.parse(
        (messageParams(childStarted).thread as JsonObject).id,
      );
      await fixture.collector.waitFor((event) => turnEvent(event, "turn/completed", turnId));
      const store = fixture.mappingStore;
      const before = await store.getThread(childId);
      expect(before).toMatchObject({
        state: "ready",
        subagent: { parentHostThreadId: parentId },
        turnMappings: [],
      });
      expect(readSnapshot).not.toHaveBeenCalled();

      // Measure the viewer request only; creation of the parent and child above is intentional.
      const open = vi.spyOn(adapter, "open");
      const writes = [
        vi.spyOn(store, "reconcileTurnMappings"),
        vi.spyOn(store, "repairAntigravityTurnMappings"),
        vi.spyOn(store, "saveTurnTimes"),
        vi.spyOn(store, "updateMetadata"),
        vi.spyOn(store, "createProvisional"),
        vi.spyOn(store, "commitReady"),
        vi.spyOn(store, "rebindSubagentSession"),
      ];
      const reply = await call(fixture, 3, RELATED_THREADS_HOST_READ_METHOD, {
        mode: "readHistory",
        kind: "subagent",
        parentId,
        childId,
      });
      expect(reply.result).toMatchObject({
        owner: "external",
        bodyAvailable: true,
        observedSubagentModel: "fixture-child-model",
        nextCursor: null,
        data: [
          {
            id: expect.any(String),
            items: expect.arrayContaining([
              expect.objectContaining({ type: "agentMessage", text: "Child result" }),
              expect.objectContaining({
                type: "collabAgentToolCall",
                id: "child-spawn",
                prompt: "Nested task",
                status: "completed",
                receiverThreadIds: [],
                agentsStates: {},
              }),
            ]),
          },
        ],
      });
      expect(readSnapshot).toHaveBeenCalledExactlyOnceWith({
        parent: before!.nativeSessionRef,
        nativeSubagentId: "native-child",
        cwd: before!.cwd,
        availableOnly: true,
      });
      expect(open).not.toHaveBeenCalled();
      for (const write of writes) expect(write).not.toHaveBeenCalled();
      expect(await store.getThread(childId)).toEqual(before);
    } finally {
      await closeFixture(fixture);
    }
  });

  it("shows a running side chat before completion and keeps archived parents unavailable", async () => {
    const fixture = createFixture();
    try {
      const parentId = await startExternalThread(fixture, "codexhost/pi-native", 1, {
        historyMode: "paginated",
      });
      await runTurn(
        fixture,
        2,
        parentId,
        fixture.adapter.sessions[0]!,
        "Parent input",
        "Parent reply",
      );
      const fork = await call(fixture, 3, "thread/fork", {
        threadId: parentId,
        attachToSource: true,
        excludeTurns: true,
      });
      const childId = ((fork.result as JsonObject).thread as JsonObject).id as string;
      const session = fixture.adapter.sessions[1]!;
      const start = await call(fixture, 4, "turn/start", {
        threadId: childId,
        input: [{ type: "text", text: "Side input" }],
      });
      const turnId = ((start.result as JsonObject).turn as JsonObject).id as string;
      await fixture.collector.waitFor((event) => turnEvent(event, "turn/started", turnId));
      session.appendText("Live side reply");
      await fixture.collector.waitFor((event) =>
        turnEvent(event, "item/agentMessage/delta", turnId),
      );
      const scopedRead = { mode: "readHistory", parentId, childId, kind: "sidechat" } as const;
      const current = await call(fixture, 5, RELATED_THREADS_HOST_READ_METHOD, scopedRead);
      expect(current.result).toMatchObject({ bodyAvailable: true, data: [{ id: turnId }] });
      expect(JSON.stringify(current.result)).toContain("Live side reply");
      expect(JSON.stringify(current.result)).not.toContain("Parent reply");
      session.succeedTurn();
      await fixture.collector.waitFor((event) => turnEvent(event, "turn/completed", turnId));
      const settled = await call(fixture, 6, RELATED_THREADS_HOST_READ_METHOD, scopedRead);
      expect(settled.result).toMatchObject({ bodyAvailable: true, data: [{ id: turnId }] });
      const archived = await call(fixture, 7, "thread/archive", { threadId: parentId });
      expect(archived.error).toBeUndefined();
      const inaccessible = await call(fixture, 9, RELATED_THREADS_HOST_READ_METHOD, scopedRead);
      expect(inaccessible.error).toBeDefined();
      expect(inaccessible.result).toBeUndefined();
    } finally {
      await closeFixture(fixture);
    }
  });

  it("never calls adapter.open({ kind: 'resume' }) for a cold external Side Chat without readSnapshot, while preserving ordinary Desktop resume", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ch-related-host-cold-"));
    const saved = new Map<string, HostThreadSnapshot>();
    let fixture = createFixture({ mappingStoreDirectory: dir });
    try {
      const parentId = await startExternalThread(fixture, "codexhost/pi-native", 1, {
        historyMode: "paginated",
      });
      await runTurn(
        fixture,
        2,
        parentId,
        fixture.adapter.sessions[0]!,
        "Parent turn 1",
        "Parent reply 1",
      );

      const forked = await call(fixture, 3, "thread/fork", {
        threadId: parentId,
        attachToSource: true,
        excludeTurns: true,
      });
      const sideId = ((forked.result as JsonObject).thread as JsonObject).id as string;
      const sideSession = fixture.adapter.sessions[1]!;
      const sideHistoryTurnId = await runTurn(
        fixture,
        4,
        sideId,
        sideSession,
        "Side chat question",
        "Side chat answer",
      );

      const sideSnap = await sideSession.readSnapshot();
      expect(sideSnap.ok).toBe(true);
      if (sideSnap.ok) {
        saved.set(sideSession.initialState.nativeRef!.nativeSessionId, sideSnap.value);
      }

      await closeFixture(fixture);

      // Restart Host with a Kimi-like adapter that has NO static `readSnapshot`
      const resumeAdapter = new ResumeOnlyAdapter(saved);
      const openSpy = vi.spyOn(resumeAdapter, "open");
      fixture = createFixture({
        mappingStoreDirectory: dir,
        externalAdapters: new Map([["pi", resumeAdapter]]),
        externalOnly: true,
      });
      await vi.waitFor(() => fixture.mappingStore.listSectionPlacements());
      const ro = await fixture.host.handleClientRequest(RELATED_THREADS_HOST_READ_METHOD, {
        mode: "readHistory",
        parentId: parentId,
        childId: sideId,
        kind: "sidechat",
        limit: 10,
      });
      expect(ro.error).toBeUndefined();
      expect(ro.result).toMatchObject({
        mode: "readHistory",
        owner: "external",
        bodyAvailable: false,
        reason: "cold-read-unsupported",
        data: [],
        nextCursor: null,
      });
      expect(openSpy).toHaveBeenCalledTimes(0);

      // 2. Ordinary Desktop `thread/turns/list` still resumes the cold Harness session as before
      const desktopTurns = await call(fixture, 11, "thread/turns/list", {
        threadId: sideId,
        limit: 10,
      });
      expect(desktopTurns.error).toBeUndefined();
      expect(openSpy).toHaveBeenCalledTimes(1);
      expect(openSpy).toHaveBeenCalledWith(expect.objectContaining({ kind: "resume" }));
      const turns = (desktopTurns.result as { data: JsonObject[] }).data;
      expect(turns).toHaveLength(1);

      await closeFixture(fixture);
      const turnAdapter = new ResumeOnlyAdapter(saved);
      fixture = createFixture({
        mappingStoreDirectory: dir,
        externalAdapters: new Map([["pi", turnAdapter]]),
        externalOnly: true,
      });
      const started = await call(fixture, 12, "turn/start", {
        threadId: sideId,
        input: [{ type: "text", text: "Side chat follow-up" }],
      });
      const turnId = ((started.result as JsonObject).turn as JsonObject).id as string;
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/started", turnId));
      const loaded = await fixture.host.handleClientRequest(RELATED_THREADS_HOST_READ_METHOD, {
        mode: "readHistory",
        parentId,
        childId: sideId,
        kind: "sidechat",
      });
      expect(loaded.result).toMatchObject({
        bodyAvailable: true,
        data: [{ id: turnId }, { id: sideHistoryTurnId }],
        nextCursor: null,
      });
      expect(JSON.stringify(loaded.result)).toContain("Side chat answer");
      expect(turnAdapter.sessions).toHaveLength(1);
      turnAdapter.sessions[0]!.succeedTurn();
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));
    } finally {
      await closeFixture(fixture);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces Side Chat inheritedTurnCount boundary on cold, hot, and older-page reads (explicit 0 allowed, missing boundary blocked)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ch-related-host-boundary-"));
    const saved = new Map<string, HostThreadSnapshot>();
    let fixture = createFixture({ mappingStoreDirectory: dir });
    try {
      const parentId = await startExternalThread(fixture, "codexhost/pi-native", 1, {
        historyMode: "paginated",
      });
      const parentSession = fixture.adapter.sessions[0]!;
      await runTurn(fixture, 2, parentId, parentSession, "Parent secret P1", "Parent answer P1");
      await runTurn(fixture, 3, parentId, parentSession, "Parent secret P2", "Parent answer P2");

      // Fork #1: explicit boundary (inheritedTurnCount = 2) + 2 own turns (S1, S2)
      const forkKnown = await call(fixture, 4, "thread/fork", {
        threadId: parentId,
        attachToSource: true,
        excludeTurns: true,
      });
      const sideKnownId = ((forkKnown.result as JsonObject).thread as JsonObject).id as string;
      const sideKnownSession = fixture.adapter.sessions.at(-1)!;
      await runTurn(fixture, 5, sideKnownId, sideKnownSession, "Side own S1", "Side answer S1");
      await runTurn(
        fixture,
        6,
        sideKnownId,
        sideKnownSession,
        "Side own S2",
        "Side answer S2",
        () => {
          // CodeBuddy can record an Agent tool failure before it obtains a native child ID.
          const failed = sideKnownSession.startSubagentDelegation({
            subagentId: "display-only-call",
            description: "Agent never started",
            background: false,
            status: "failed",
          });
          sideKnownSession.completeItem(failed, {
            status: "failed",
            error: { code: "nativeFailure", message: "Agent did not start", retryable: false },
          });
        },
      );

      // Fork #2: will simulate a legacy persisted record with MISSING inheritedTurnCount (undefined)
      const forkUnknown = await call(fixture, 7, "thread/fork", {
        threadId: parentId,
        attachToSource: true,
        excludeTurns: true,
      });
      const sideUnknownId = ((forkUnknown.result as JsonObject).thread as JsonObject).id as string;
      const sideUnknownSession = fixture.adapter.sessions.at(-1)!;
      await runTurn(
        fixture,
        8,
        sideUnknownId,
        sideUnknownSession,
        "Side unknown S1",
        "Side unknown answer S1",
      );

      // Fork #3: explicit zero inheritedTurnCount = 0 (attached to a 0-turn parent)
      const zeroParentId = await startExternalThread(fixture, "codexhost/pi-native", 9, {
        historyMode: "paginated",
      });
      const forkZero = await call(fixture, 10, "thread/fork", {
        threadId: zeroParentId,
        attachToSource: true,
        excludeTurns: true,
      });
      const sideZeroId = ((forkZero.result as JsonObject).thread as JsonObject).id as string;
      const sideZeroSession = fixture.adapter.sessions.at(-1)!;
      await runTurn(
        fixture,
        11,
        sideZeroId,
        sideZeroSession,
        "Zero-inherited S1",
        "Zero-inherited answer S1",
      );

      for (const [id, session] of [
        [sideKnownId, sideKnownSession],
        [sideUnknownId, sideUnknownSession],
        [sideZeroId, sideZeroSession],
      ] as const) {
        const rec = await fixture.mappingStore.getThread(hostThreadIdSchema.parse(id));
        const ref = rec?.nativeSessionRef?.nativeSessionId;
        if (!ref) continue;
        const snap = await session.readSnapshot();
        if (snap.ok) saved.set(ref, snap.value);
      }

      const unknownRec = await fixture.mappingStore.getThread(
        hostThreadIdSchema.parse(sideUnknownId),
      );
      expect(unknownRec?.inheritedTurnCount).toBe(2);
      const zeroRec = await fixture.mappingStore.getThread(hostThreadIdSchema.parse(sideZeroId));
      expect(zeroRec?.inheritedTurnCount).toBe(0);

      await closeFixture(fixture);

      // Clear `inheritedTurnCount` on `sideUnknownId` in persisted MappingStore JSON to model a legacy/malformed record
      const recordFile = path.join(dir, "threads", `${sideUnknownId}.json`);
      const parsed = JSON.parse(readFileSync(recordFile, "utf8")) as Record<string, unknown>;
      delete parsed.inheritedTurnCount;
      writeFileSync(recordFile, JSON.stringify(parsed, null, 2), "utf8");

      // Restart with snapshot-capable adapter (zero adapter.open!)
      const snapAdapter = new SnapshotCapableAdapter(saved);
      const openSpy = vi.spyOn(snapAdapter, "open");
      fixture = createFixture({
        mappingStoreDirectory: dir,
        externalAdapters: new Map([["pi", snapAdapter]]),
      });
      await fixture.ready;

      const mappingId = hostThreadIdSchema.parse(sideKnownId);
      const before = await fixture.mappingStore.getThread(mappingId);
      const historyWrites = [
        vi.spyOn(fixture.mappingStore, "repairAntigravityTurnMappings"),
        vi.spyOn(fixture.mappingStore, "reconcileTurnMappings"),
        vi.spyOn(fixture.mappingStore, "saveTurnTimes"),
        vi.spyOn(fixture.mappingStore, "updateMetadata"),
        vi.spyOn(fixture.mappingStore, "createProvisional"),
        vi.spyOn(fixture.mappingStore, "commitReady"),
      ];

      // (a) Explicit inheritedTurnCount = 2: cold head page (limit 1 -> S2) + older page (cursor -> S1), ZERO P1/P2!
      const knownHead = await call(fixture, 20, RELATED_THREADS_HOST_READ_METHOD, {
        mode: "readHistory",
        parentId: parentId,
        childId: sideKnownId,
        kind: "sidechat",
        limit: 1,
      });
      const headRes = knownHead.result as {
        bodyAvailable: boolean;
        data: JsonObject[];
        nextCursor: string | null;
      };
      expect(headRes.bodyAvailable).toBe(true);
      expect(headRes.data).toHaveLength(1);
      expect(JSON.stringify(headRes.data)).toContain("Side own S2");
      const failedCard = (headRes.data[0]!.items as JsonObject[]).find(
        (item) => item.type === "collabAgentToolCall",
      );
      expect(failedCard).toMatchObject({
        tool: "spawnAgent",
        status: "failed",
        receiverThreadIds: [],
      });
      expect(failedCard?.agentsStates).toEqual({});
      expect(JSON.stringify(headRes.data)).not.toContain("Parent secret");
      expect(headRes.nextCursor).toBeTruthy();

      const knownOlder = await call(fixture, 21, RELATED_THREADS_HOST_READ_METHOD, {
        mode: "readHistory",
        parentId: parentId,
        childId: sideKnownId,
        kind: "sidechat",
        cursor: headRes.nextCursor,
        limit: 5,
      });
      const olderRes = knownOlder.result as {
        bodyAvailable: boolean;
        data: JsonObject[];
        nextCursor: string | null;
      };
      expect(olderRes.bodyAvailable).toBe(true);
      expect(olderRes.data).toHaveLength(1);
      expect(JSON.stringify(olderRes.data)).toContain("Side own S1");
      expect(JSON.stringify(olderRes.data)).not.toContain("Parent secret");
      expect(olderRes.nextCursor).toBeNull();

      // (b) Explicit inheritedTurnCount = 0: allowed cleanly!
      const zeroRes = await call(fixture, 22, RELATED_THREADS_HOST_READ_METHOD, {
        mode: "readHistory",
        parentId: zeroParentId,
        childId: sideZeroId,
        kind: "sidechat",
        limit: 10,
      });
      expect(zeroRes.result).toMatchObject({ bodyAvailable: true });
      expect(JSON.stringify((zeroRes.result as { data: JsonObject[] }).data)).toContain(
        "Zero-inherited S1",
      );

      // (c) Missing inheritedTurnCount: cold read MUST hide body (unknown-inherited-boundary), zero parent leakage!
      const unknownCold = await call(fixture, 23, RELATED_THREADS_HOST_READ_METHOD, {
        mode: "readHistory",
        parentId: parentId,
        childId: sideUnknownId,
        kind: "sidechat",
        limit: 10,
      });
      expect(unknownCold.result).toMatchObject({
        mode: "readHistory",
        owner: "external",
        bodyAvailable: false,
        reason: "unknown-inherited-boundary",
        data: [],
        nextCursor: null,
      });
      expect(openSpy).toHaveBeenCalledTimes(0);

      const nativeId = before!.nativeSessionRef!.nativeSessionId;
      const original = saved.get(nativeId)!;
      const last = original.turns.at(-1)!;
      saved.set(nativeId, {
        ...original,
        turns: [
          ...original.turns,
          { ...last, nativeTurnRef: { ...last.nativeTurnRef, nativeTurnKey: "not-mapped-yet" } },
        ],
      });
      const unaligned = await call(fixture, 26, RELATED_THREADS_HOST_READ_METHOD, {
        mode: "readHistory",
        parentId,
        childId: sideKnownId,
        kind: "sidechat",
      });
      expect(unaligned.result).toMatchObject({
        bodyAvailable: false,
        reason: "cold-read-unsupported",
        data: [],
      });
      expect(await fixture.mappingStore.getThread(mappingId)).toEqual(before);
      for (const write of historyWrites) expect(write).not.toHaveBeenCalled();
      saved.set(nativeId, original);

      // Listing turns can succeed statelessly. Explicitly load the legacy Side Chat first.
      const resumed = await call(fixture, 24, "thread/resume", {
        threadId: sideUnknownId,
        excludeTurns: true,
      });
      expect(resumed.result).toMatchObject({ thread: { id: sideUnknownId } });
      expect(openSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "resume",
          nativeRef: unknownRec!.nativeSessionRef,
        }),
      );
      const unknownHot = await call(fixture, 25, RELATED_THREADS_HOST_READ_METHOD, {
        mode: "readHistory",
        parentId: parentId,
        childId: sideUnknownId,
        kind: "sidechat",
        limit: 10,
      });
      expect(unknownHot.result).toMatchObject({
        bodyAvailable: false,
        reason: "unknown-inherited-boundary",
        data: [],
      });
    } finally {
      await closeFixture(fixture);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("verifies external subagent #151 in O(1) against parent's current Native Session and rejects rolled-back children", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ch-related-host-151-"));
    const store = new MappingStore({ directory: dir });
    const fixture = createFixture({ mappingStore: store });
    try {
      const parentId = await startExternalThread(fixture, "codexhost/pi-native", 1, {
        historyMode: "paginated",
      });
      await runTurn(
        fixture,
        2,
        parentId,
        fixture.adapter.sessions[0]!,
        "Spawn many workers",
        "Spawned",
      );

      const parentRecord = await store.getThread(hostThreadIdSchema.parse(parentId));
      expect(parentRecord?.nativeSessionRef).toBeTruthy();
      const parentRef = parentRecord!.nativeSessionRef!;

      const childIds: string[] = [];
      for (let i = 1; i <= 155; i += 1) {
        const childId = hostThreadIdSchema.parse(
          `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
        );
        await store.createProvisional({
          hostThreadId: childId,
          createRequestId: `subagent-test-${i}`,
          harnessId: parentRecord!.harnessId,
          cwd: dir,
          title: `Worker #${i}`,
          transportModelId: parentRecord!.transportModelId,
          ephemeral: false,
          historyMode: "paginated",
          subagent: {
            parentHostThreadId: parentRecord!.hostThreadId,
            nativeSubagentId: `native-sub-${i}`,
          },
        });
        await store.commitReady({
          hostThreadId: childId,
          nativeSessionRef: parentRef,
        });
        childIds.push(childId);
      }

      const rolledBackId = hostThreadIdSchema.parse("00000000-0000-4000-8000-999999999999");
      await store.createProvisional({
        hostThreadId: rolledBackId,
        createRequestId: "subagent-rolled-back",
        harnessId: parentRecord!.harnessId,
        cwd: dir,
        title: "Rolled Back Worker",
        transportModelId: parentRecord!.transportModelId,
        ephemeral: false,
        historyMode: "paginated",
        subagent: {
          parentHostThreadId: parentRecord!.hostThreadId,
          nativeSubagentId: "native-sub-old",
        },
      });
      await store.commitReady({
        hostThreadId: rolledBackId,
        nativeSessionRef: { ...parentRef, nativeSessionId: "stale-pre-rollback-session" },
      });

      const check151 = await call(fixture, 30, RELATED_THREADS_HOST_READ_METHOD, {
        mode: "verifyExternalRelation",
        parentId,
        childId: childIds[150]!,
        kind: "subagent",
      });
      expect(check151.result).toMatchObject({
        mode: "verifyExternalRelation",
        owner: "external",
        verified: true,
      });

      const check155 = await call(fixture, 31, RELATED_THREADS_HOST_READ_METHOD, {
        mode: "verifyExternalRelation",
        parentId,
        childId: childIds[154]!,
        kind: "subagent",
      });
      expect(check155.result).toMatchObject({
        mode: "verifyExternalRelation",
        owner: "external",
        verified: true,
      });

      const checkRolledBack = await call(fixture, 32, RELATED_THREADS_HOST_READ_METHOD, {
        mode: "verifyExternalRelation",
        parentId,
        childId: rolledBackId,
        kind: "subagent",
      });
      expect(checkRolledBack.result).toMatchObject({
        mode: "verifyExternalRelation",
        owner: "external",
        verified: false,
        reason: "relation-mismatch",
      });
    } finally {
      await closeFixture(fixture);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
