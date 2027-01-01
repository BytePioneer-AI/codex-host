import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MappingStore } from "@codexhost/mapping-store";
import {
  ROLES_SET_THREAD_METHOD,
  harnessIdSchema,
  hostThreadIdSchema,
  type AgentRole,
  type ThreadRoleSnapshot,
} from "@codexhost/shared-contracts";

import { OfficialRoleReplay } from "../src/codex-runtime/official-role-replay.js";
import {
  ExternalThreadRepository,
  createExternalThreadRecordInput,
} from "../src/external-thread-repository.js";
import {
  RoleCompactionTracker,
  createHostThreadRoleSetter,
  createOfficialRoleBridge,
  executeOfficialRoleRequest,
  prepareOfficialRoleTurnStart,
  roleClearInstructions,
  roleInstructions,
  roleSnapshot,
  roleSwitchInstructions,
  setThreadRoleInPlace,
  syncQueuedOfficialTurnRole,
} from "../src/role-threads.js";
import { DesktopRequestQueue, serializedThreadMethods } from "../src/desktop-request-queue.js";
import { dispatchRoleRequest, handleRoleRequest, roleRequestThreadId } from "../src/roles-host.js";
import { RoleStore } from "../src/role-store.js";

const REVIEWER: AgentRole = {
  slug: "reviewer",
  name: "Reviewer",
  avatar: "builtin:reviewer-otter",
  accentColor: "sage",
  description: "Reviews diffs",
  harnessId: harnessIdSchema.parse("claude-code"),
  instructions: "Review carefully for bugs and regressions.",
  updatedAt: "2026-12-01T00:00:00.000Z",
};

const ARCHITECT: AgentRole = {
  slug: "architect",
  name: "Architect",
  avatar: "builtin:architect-otter",
  accentColor: "mist",
  description: "Designs systems",
  harnessId: harnessIdSchema.parse("codex"),
  instructions: "Focus on architecture and clean boundaries.",
  updatedAt: "2026-12-01T00:00:00.000Z",
};

const EMPTY_ROLE: AgentRole = {
  ...REVIEWER,
  slug: "blank-role",
  name: "Blank Role",
  instructions: "   ",
};

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ch-thread-role-switch-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("in-place thread role switching (#3445)", () => {
  it("assigns, replaces, and clears roles on external threads across unsent and delivered states", async () => {
    const dir = await makeTempDir();
    const store = new MappingStore({ directory: dir });
    await store.initialize();
    const repository = new ExternalThreadRepository(store);
    const threadId = hostThreadIdSchema.parse("ch_thr_external_role_switch");
    await store.createProvisional(
      createExternalThreadRecordInput({
        hostThreadId: threadId,
        harnessId: harnessIdSchema.parse("claude-code"),
        cwd: dir,
        transportModelId: "codexhost-ext:claude-code",
        ephemeral: false,
        historyMode: "paginated",
        pendingInjectedText: ["keep-this-context"],
      }),
    );

    const roleMap = new Map<string, AgentRole>([
      [REVIEWER.slug, REVIEWER],
      [ARCHITECT.slug, ARCHITECT],
      [EMPTY_ROLE.slug, EMPTY_ROLE],
    ]);
    const compactions = new RoleCompactionTracker();
    const updatedEvents: string[] = [];

    const setRole = (roleSlug: string | null) =>
      setThreadRoleInPlace({
        threadId,
        roleSlug,
        getRole: async (slug) => roleMap.get(slug) ?? null,
        findExternal: (id) => repository.find(id),
        setExternalRole: (id, snapshot, pendingRoleText) =>
          repository.setExternalThreadRole(hostThreadIdSchema.parse(id), snapshot, pendingRoleText),
        getOfficialSnapshot: (id) => repository.getOfficialRoleSnapshot(id),
        replaceOfficialSnapshot: (id, snapshot) =>
          repository.replaceOfficialRoleSnapshot(id, snapshot),
        compactions,
        onUpdated: (id) => updatedEvents.push(id),
      });

    // 1. Plain thread -> Reviewer (fresh assignment, keeps non-role pendingInjectedText).
    const first = await setRole(REVIEWER.slug);
    expect(first).toEqual({ ok: true, roleSnapshot: roleSnapshot(REVIEWER) });
    let record = await repository.find(threadId);
    expect(record?.roleSnapshot).toEqual(roleSnapshot(REVIEWER));
    expect(record?.pendingInjectedText).toEqual(["keep-this-context", roleInstructions(REVIEWER)]);

    // 2. Unsent Reviewer -> Architect replaces the unsent role envelope without switch phrasing.
    const second = await setRole(ARCHITECT.slug);
    expect(second).toEqual({ ok: true, roleSnapshot: roleSnapshot(ARCHITECT) });
    record = await repository.find(threadId);
    expect(record?.roleSnapshot).toEqual(roleSnapshot(ARCHITECT));
    expect(record?.pendingInjectedText).toEqual(["keep-this-context", roleInstructions(ARCHITECT)]);

    // 3. Unsent Architect -> null cancels the unsent role cleanly without injecting a clear notice.
    const third = await setRole(null);
    expect(third).toEqual({ ok: true, roleSnapshot: null });
    record = await repository.find(threadId);
    expect(record?.roleSnapshot).toBeUndefined();
    expect(record?.pendingInjectedText).toEqual(["keep-this-context"]);

    // 4. Assign Reviewer and simulate Turn 1 delivering pendingInjectedText.
    await setRole(REVIEWER.slug);
    record = await repository.find(threadId);
    const through =
      (record?.releasedInjectedTexts ?? 0) + (record?.pendingInjectedText?.length ?? 0);
    await store.consumePendingInjectedText(threadId, through, {
      hostTurnId: "turn-1" as never,
      length: 10,
      sha256: "abc",
      offset: 0,
    });
    record = await repository.find(threadId);
    expect(record?.pendingInjectedText).toBeUndefined();

    // 5. Delivered Reviewer -> Architect queues roleSwitchInstructions (mode="switch").
    const switched = await setRole(ARCHITECT.slug);
    expect(switched).toEqual({ ok: true, roleSnapshot: roleSnapshot(ARCHITECT) });
    record = await repository.find(threadId);
    expect(record?.pendingInjectedText).toEqual([roleSwitchInstructions(ARCHITECT)]);

    // 6. Delivered Reviewer -> unsent Architect -> null MUST queue roleClearInstructions so the LLM drops Reviewer.
    const cleared = await setRole(null);
    expect(cleared).toEqual({ ok: true, roleSnapshot: null });
    record = await repository.find(threadId);
    expect(record?.roleSnapshot).toBeUndefined();
    expect(record?.pendingInjectedText).toEqual([roleClearInstructions()]);

    // 7. Delivered Reviewer -> cleared -> Reviewer again queues roleSwitchInstructions.
    const reassigned = await setRole(REVIEWER.slug);
    expect(reassigned).toEqual({ ok: true, roleSnapshot: roleSnapshot(REVIEWER) });
    record = await repository.find(threadId);
    expect(record?.pendingInjectedText).toEqual([roleSwitchInstructions(REVIEWER)]);

    // 8. Persistence across MappingStore reopen.
    await store.close();
    const reopened = new MappingStore({ directory: dir });
    await reopened.initialize();
    const persisted = await reopened.getThread(threadId);
    expect(persisted?.roleSnapshot).toEqual(roleSnapshot(REVIEWER));
    expect(persisted?.pendingInjectedText).toEqual([roleSwitchInstructions(REVIEWER)]);
    expect(updatedEvents.length).toBeGreaterThanOrEqual(6);
    await reopened.close();
  });

  it("injects and replays role switches and clears cleanly on official Codex threads", async () => {
    const dir = await makeTempDir();
    const store = new MappingStore({ directory: dir });
    await store.initialize();
    const repository = new ExternalThreadRepository(store);
    const replay = new OfficialRoleReplay(dir, () => undefined);
    const compactions = new RoleCompactionTracker();
    const threadId = "thr_official_role_switch";
    const roleMap = new Map<string, AgentRole>([
      [REVIEWER.slug, REVIEWER],
      [ARCHITECT.slug, ARCHITECT],
    ]);

    const setRole = (roleSlug: string | null) =>
      setThreadRoleInPlace({
        threadId,
        roleSlug,
        getRole: async (slug) => roleMap.get(slug) ?? null,
        findExternal: (id) => repository.find(id),
        setExternalRole: (id, snapshot, pendingRoleText) =>
          repository.setExternalThreadRole(hostThreadIdSchema.parse(id), snapshot, pendingRoleText),
        getOfficialSnapshot: (id) => repository.getOfficialRoleSnapshot(id),
        replaceOfficialSnapshot: (id, snapshot) =>
          repository.replaceOfficialRoleSnapshot(id, snapshot),
        compactions,
        onUpdated: () => undefined,
      });

    // 1. Plain official thread -> Reviewer -> null before any turn results in no injection.
    expect(await setRole(REVIEWER.slug)).toEqual({
      ok: true,
      roleSnapshot: roleSnapshot(REVIEWER),
    });
    expect(await setRole(null)).toEqual({ ok: true, roleSnapshot: null });
    expect(compactions.token(threadId)).toBe(0);

    // 2. Assign Reviewer and prepare next turn/start.
    await setRole(REVIEWER.slug);
    const preparedAssign = await prepareOfficialRoleTurnStart({
      method: "turn/start",
      params: { threadId, input: [{ type: "text", text: "Check this diff" }] },
      compactions,
      getSnapshot: (id) => repository.getOfficialRoleSnapshot(id),
      getRole: async (slug) => roleMap.get(slug) ?? null,
    });
    expect(preparedAssign?.params).toBeDefined();
    expect(preparedAssign?.receipt).toBeDefined();
    const sentText = (preparedAssign?.params?.input as Array<{ text: string }>)[0]?.text ?? "";
    expect(sentText).toContain(roleInstructions(REVIEWER));
    expect(sentText).toContain("Check this diff");

    // Verify OfficialRoleReplay strips the injected envelope cleanly from turn/start and thread/read.
    const turnStartResponse = {
      result: {
        turn: {
          id: "turn-assign",
          items: [{ type: "userMessage", content: [{ type: "text", text: sentText }] }],
        },
      },
    };
    await replay.response("turn/start", { threadId }, turnStartResponse, preparedAssign?.receipt);
    expect((turnStartResponse.result.turn.items[0]?.content[0] as { text: string }).text).toBe(
      "Check this diff",
    );
    compactions.clear(threadId, preparedAssign?.token);

    // 3. Delivered Reviewer -> Architect -> clear (before turn) delivers roleClearInstructions even though snapshot is null.
    await setRole(ARCHITECT.slug);
    expect(await repository.getOfficialRoleSnapshot(threadId)).toEqual(roleSnapshot(ARCHITECT));
    await setRole(null);
    expect(await repository.getOfficialRoleSnapshot(threadId)).toBeNull();

    const preparedClear = await prepareOfficialRoleTurnStart({
      method: "turn/start",
      params: { threadId, input: [{ type: "text", text: "Back to normal" }] },
      compactions,
      getSnapshot: (id) => repository.getOfficialRoleSnapshot(id),
      getRole: async (slug) => roleMap.get(slug) ?? null,
    });
    const clearText = (preparedClear?.params?.input as Array<{ text: string }>)[0]?.text ?? "";
    expect(clearText).toContain(roleClearInstructions());
    expect(clearText).toContain("Back to normal");
    const clearResponse = {
      result: {
        turn: {
          id: "turn-clear",
          items: [{ type: "userMessage", content: [{ type: "text", text: clearText }] }],
        },
      },
    };
    await replay.response("turn/start", { threadId }, clearResponse, preparedClear?.receipt);
    expect((clearResponse.result.turn.items[0]?.content[0] as { text: string }).text).toBe(
      "Back to normal",
    );

    // 4. Unknown role fails cleanly without modifying stored snapshot.
    await setRole(ARCHITECT.slug);
    const unknown = await setRole("missing-role");
    expect(unknown).toEqual({ ok: false, message: "Role not found: missing-role" });
    expect(await repository.getOfficialRoleSnapshot(threadId)).toEqual(roleSnapshot(ARCHITECT));

    // 5. Official snapshot persists across reopen when set.
    await store.close();
    const reopened = new MappingStore({ directory: dir });
    await reopened.initialize();
    expect(await reopened.getOfficialRoleSnapshot(threadId)).toEqual(roleSnapshot(ARCHITECT));
    await reopened.close();
  });

  it("handles codexhost/roles/setThread through handleRoleRequest", async () => {
    const dir = await makeTempDir();
    const roleStore = new RoleStore({ directory: path.join(dir, "roles") });
    let captured: { threadId: string; roleSlug: string | null } | undefined;
    const expected: ThreadRoleSnapshot = roleSnapshot(REVIEWER);

    const response = await handleRoleRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: ROLES_SET_THREAD_METHOD,
        params: { threadId: "thr_123", roleSlug: REVIEWER.slug },
      },
      roleStore,
      undefined,
      undefined,
      undefined,
      async (input) => {
        captured = input;
        return { ok: true, roleSnapshot: expected };
      },
    );
    expect(captured).toEqual({ threadId: "thr_123", roleSlug: REVIEWER.slug });
    expect(response).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { roleSnapshot: expected },
    });
    expect(serializedThreadMethods.has(ROLES_SET_THREAD_METHOD)).toBe(true);
    expect(
      roleRequestThreadId({
        jsonrpc: "2.0",
        id: 2,
        method: ROLES_SET_THREAD_METHOD,
        params: { threadId: "thr_123", roleSlug: REVIEWER.slug },
      }),
    ).toBe("thr_123");
  });

  it("protects newly switched external role instructions from an in-flight turn's consumePendingInjectedText and syncs live.thread.roleSnapshot", async () => {
    const dir = await makeTempDir();
    const store = new MappingStore({ directory: dir });
    await store.initialize();
    const repository = new ExternalThreadRepository(store);
    const threadId = hostThreadIdSchema.parse("ch_thr_external_role_race");
    const created = await store.createProvisional(
      createExternalThreadRecordInput({
        hostThreadId: threadId,
        harnessId: harnessIdSchema.parse("claude-code"),
        cwd: dir,
        transportModelId: "codexhost-ext:claude-code",
        ephemeral: false,
        historyMode: "paginated",
        roleSnapshot: roleSnapshot(REVIEWER),
        pendingInjectedText: [roleInstructions(REVIEWER)],
      }),
    );
    const live = {
      record: created,
      thread: { id: threadId, roleSnapshot: roleSnapshot(REVIEWER) } as Record<string, unknown>,
    };
    const setter = createHostThreadRoleSetter({
      roles: {
        get: async (slug) =>
          slug === ARCHITECT.slug ? ARCHITECT : slug === REVIEWER.slug ? REVIEWER : null,
      },
      repository,
      liveExternal: new Map([[threadId, live]]),
      compactions: new RoleCompactionTracker(),
      onUpdated: () => undefined,
    });

    // Turn 1 starts while pendingInjectedText=[Reviewer], capturing through=1.
    const inFlightThrough =
      (created.releasedInjectedTexts ?? 0) + (created.pendingInjectedText?.length ?? 0);
    expect(inFlightThrough).toBe(1);

    // Mid-turn, user switches role to Architect. live.thread.roleSnapshot updates immediately.
    const switched = await setter({ threadId, roleSlug: ARCHITECT.slug });
    expect(switched).toEqual({ ok: true, roleSnapshot: roleSnapshot(ARCHITECT) });
    expect(live.thread.roleSnapshot).toEqual(roleSnapshot(ARCHITECT));

    // Turn 1 finishes and consumes its captured through=1 -> Architect's pending entry MUST survive!
    await store.consumePendingInjectedText(threadId, inFlightThrough, {
      hostTurnId: "turn-inflight" as never,
      length: 10,
      sha256: "abc",
      offset: 0,
    });
    const afterConsume = await repository.find(threadId);
    expect(afterConsume?.pendingInjectedText).toEqual([roleInstructions(ARCHITECT)]);

    // Clearing removes live.thread.roleSnapshot as well as live.record.roleSnapshot.
    const cleared = await setter({ threadId, roleSlug: null });
    expect(cleared).toEqual({ ok: true, roleSnapshot: null });
    expect("roleSnapshot" in live.thread).toBe(false);
    await store.close();
  });

  it("preserves unsent official role override across compaction marks and Host restart until confirmed accepted", async () => {
    const dir = await makeTempDir();
    let store = new MappingStore({ directory: dir });
    await store.initialize();
    let repository = new ExternalThreadRepository(store);
    const threadId = "thr_official_restart";
    const roleMap = new Map<string, AgentRole>([
      [REVIEWER.slug, REVIEWER],
      [ARCHITECT.slug, ARCHITECT],
    ]);
    const compactions = new RoleCompactionTracker();
    const setter = createHostThreadRoleSetter({
      roles: { get: async (slug) => roleMap.get(slug) ?? null },
      repository,
      liveExternal: new Map(),
      compactions,
      onUpdated: () => undefined,
    });

    // Establish delivered Reviewer, then clear to plain -> pending clear override persisted on disk.
    await store.saveOfficialRoleSnapshot(threadId, roleSnapshot(REVIEWER));
    expect(await setter({ threadId, roleSlug: null })).toEqual({ ok: true, roleSnapshot: null });

    // Compaction mark without override MUST NOT wipe the pending clear override.
    compactions.mark(threadId);
    expect(compactions.override(threadId)?.envelope).toBe(roleClearInstructions());

    // Simulate Host restart: reopen MappingStore and construct a brand-new empty RoleCompactionTracker.
    await store.close();
    store = new MappingStore({ directory: dir });
    await store.initialize();
    repository = new ExternalThreadRepository(store);
    const restartedCompactions = new RoleCompactionTracker();

    // First turn after restart still injects the persisted clear envelope.
    const prepared = await prepareOfficialRoleTurnStart({
      method: "turn/start",
      params: { threadId, input: [{ type: "text", text: "After restart" }] },
      compactions: restartedCompactions,
      repository,
      roles: { get: async (slug) => roleMap.get(slug) ?? null },
    });
    const text = (prepared?.params?.input as Array<{ text: string }>)[0]?.text ?? "";
    expect(text).toContain(roleClearInstructions());
    expect(text).toContain("After restart");

    // Once turn is confirmed accepted, clear removes the persisted override so future restarts don't re-inject.
    restartedCompactions.clear(threadId, prepared?.token);
    await new Promise((r) => setTimeout(r, 20));
    await store.close();
    store = new MappingStore({ directory: dir });
    await store.initialize();
    expect(store.getOfficialRoleOverride(threadId)).toBeUndefined();
    await store.close();
  });

  it("serializes setThread in DesktopRequestQueue so a subsequent turn/start waits for completion", async () => {
    const queue = new DesktopRequestQueue();
    const order: string[] = [];
    let releaseRole!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseRole = resolve;
    });
    const setReq = {
      jsonrpc: "2.0" as const,
      id: 1,
      method: "codexhost/roles/setThread",
      params: { threadId: "thr-serial", roleSlug: REVIEWER.slug },
    };
    const p1 = queue.run("thr-serial", async () => {
      await dispatchRoleRequest(
        {
          dispatchReply: () => {
            throw new Error("setThread must await inline, not detach via dispatchReply");
          },
          writeJson: async () => {
            order.push("setThread:done");
          },
          roles: {} as RoleStore,
          onSetThreadRole: async () => {
            order.push("setThread:start");
            await gate;
            return { ok: true, roleSnapshot: roleSnapshot(REVIEWER) };
          },
        },
        setReq,
      );
    });
    const p2 = queue.run("thr-serial", async () => {
      order.push("turn/start");
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(order).toEqual(["setThread:start"]);
    releaseRole();
    await Promise.all([p1, p2]);
    expect(order).toEqual(["setThread:start", "setThread:done", "turn/start"]);
  });

  it("applies official role overrides to thread/queue/add, pre-queued thread/queue/start, and strips queued replay", async () => {
    const dir = await makeTempDir();
    const store = new MappingStore({ directory: dir });
    await store.initialize();
    const repository = new ExternalThreadRepository(store);
    const replay = new OfficialRoleReplay(dir, () => undefined);
    const threadId = "thr_official_queue";
    const roleMap = new Map<string, AgentRole>([
      [REVIEWER.slug, REVIEWER],
      [ARCHITECT.slug, ARCHITECT],
    ]);
    const compactions = new RoleCompactionTracker();
    const unsubConsumed = replay.subscribeQueuedReceiptConsumed((id, sha256, envelopeSha256) => {
      compactions.confirmQueuedDelivery(id, sha256, envelopeSha256, repository);
    });
    // Native Codex queue mock storing raw (unstripped) items just like Codex.
    const nativeQueue: Array<{ id: string; input: Array<{ type: string; text: string }> }> = [];
    const runOfficial = async (
      method: string,
      params: Record<string, unknown>,
      _b?: () => void,
      _id?: (id: string) => void,
      receipt?: Parameters<OfficialRoleReplay["response"]>[3],
    ) => {
      let resp: Record<string, unknown> = { result: {} };
      if (method === "thread/queue/add") {
        const id = `q-${nativeQueue.length + 1}`;
        const item = {
          id,
          input: structuredClone(params.input) as Array<{ type: string; text: string }>,
        };
        nativeQueue.push(item);
        resp = { result: { queuedSubmission: structuredClone(item) } };
      } else if (method === "thread/queue/list") {
        resp = { result: { data: structuredClone(nativeQueue) } };
      } else if (method === "thread/queue/update") {
        const target = nativeQueue.find((e) => e.id === params.queuedSubmissionId);
        if (target) {
          target.input = structuredClone(params.input) as Array<{ type: string; text: string }>;
          resp = { result: { queuedSubmission: structuredClone(target) } };
        }
      } else if (method === "thread/queue/delete") {
        const idx = nativeQueue.findIndex((e) => e.id === params.queuedSubmissionId);
        if (idx >= 0) nativeQueue.splice(idx, 1);
        resp = { result: { deleted: true } };
      } else if (method === "thread/queue/reorder") {
        const ids = params.queuedSubmissionIds as string[];
        const reordered = ids
          .map((id) => nativeQueue.find((e) => e.id === id))
          .filter((e): e is (typeof nativeQueue)[number] => e !== undefined);
        nativeQueue.splice(0, nativeQueue.length, ...reordered);
        resp = { result: {} };
      } else if (method === "thread/queue/start") {
        const idx = params.queuedSubmissionId
          ? nativeQueue.findIndex((e) => e.id === params.queuedSubmissionId)
          : 0;
        const [started] = idx >= 0 ? nativeQueue.splice(idx, 1) : [];
        resp = {
          result: {
            turn: {
              id: `turn-started-${started?.id ?? "none"}`,
              items: started
                ? [{ type: "userMessage", content: structuredClone(started.input) }]
                : [],
            },
          },
        };
      } else if (method === "turn/start") {
        resp = {
          result: {
            turn: {
              id: "turn-direct-1",
              items: [{ type: "userMessage", content: structuredClone(params.input) }],
            },
          },
        };
      }
      await replay.response(method, params as never, resp as never, receipt);
      return resp as never;
    };
    const setter = createHostThreadRoleSetter({
      roles: { get: async (slug) => roleMap.get(slug) ?? null },
      repository,
      liveExternal: new Map(),
      compactions,
      syncOfficialQueue: async (id) => {
        await syncQueuedOfficialTurnRole({
          threadId: id,
          compactions,
          repository,
          roles: { get: async (slug) => roleMap.get(slug) ?? null },
          replay,
          requestOfficial: (m, p, r) => runOfficial(m, p, undefined, undefined, r),
        });
      },
      onUpdated: () => undefined,
    });

    // 1. Switch role BEFORE queueing -> thread/queue/add injects Reviewer, strips UI reply,
    //    AND keeps override pending (not cleared until the model actually executes the turn!).
    await setter({ threadId, roleSlug: REVIEWER.slug });
    const addResp = await executeOfficialRoleRequest({
      method: "thread/queue/add",
      params: { threadId, input: [{ type: "text", text: "Queued msg 1" }] },
      options: null,
      compactions,
      repository,
      roles: { get: async (slug) => roleMap.get(slug) ?? null },
      replay,
      request: runOfficial,
    });
    expect(nativeQueue[0]?.input[0]?.text).toContain(roleInstructions(REVIEWER));
    expect(
      (addResp.result as { queuedSubmission: { input: Array<{ text: string }> } }).queuedSubmission
        .input[0]?.text,
    ).toBe("Queued msg 1");
    expect(compactions.token(threadId)).toBeGreaterThan(0);

    // 2. Editing the queued carrier via thread/queue/update preserves Reviewer; deleting it keeps Reviewer for next turn/start!
    await executeOfficialRoleRequest({
      method: "thread/queue/update",
      params: {
        threadId,
        queuedSubmissionId: "q-1",
        input: [{ type: "text", text: "Edited queued msg 1" }],
      },
      options: null,
      compactions,
      repository,
      roles: { get: async (slug) => roleMap.get(slug) ?? null },
      replay,
      request: runOfficial,
    });
    expect(nativeQueue[0]?.input[0]?.text).toContain(roleInstructions(REVIEWER));
    expect(nativeQueue[0]?.input[0]?.text).toContain("Edited queued msg 1");
    expect(compactions.token(threadId)).toBeGreaterThan(0);

    await executeOfficialRoleRequest({
      method: "thread/queue/delete",
      params: { threadId, queuedSubmissionId: "q-1" },
      options: null,
      compactions,
      repository,
      roles: { get: async (slug) => roleMap.get(slug) ?? null },
      replay,
      request: runOfficial,
    });
    expect(nativeQueue).toHaveLength(0);
    expect(compactions.token(threadId)).toBeGreaterThan(0);

    // Re-add q-1 and auto-advance via turn/started -> ONLY NOW is Reviewer marked delivered and cleared!
    await executeOfficialRoleRequest({
      method: "thread/queue/add",
      params: { threadId, input: [{ type: "text", text: "Auto-advanced msg" }] },
      options: null,
      compactions,
      repository,
      roles: { get: async (slug) => roleMap.get(slug) ?? null },
      replay,
      request: runOfficial,
    });
    const rawAutoText = nativeQueue[0]?.input[0]?.text ?? "";
    expect(rawAutoText).toContain(roleInstructions(REVIEWER));
    nativeQueue.shift();
    const liveTurnParams = {
      threadId,
      turn: {
        id: "turn-auto-1",
        items: [{ type: "userMessage", content: [{ type: "text", text: rawAutoText }] }],
      },
    };
    expect(
      await replay.notification("turn/started", liveTurnParams as never, () => undefined),
    ).toBe(true);
    expect(liveTurnParams.turn.items[0]?.content[0]?.text).toBe("Auto-advanced msg");
    expect(compactions.token(threadId)).toBe(0);

    // 3. Reorder + Clear role invalidates stale role envelopes in ALL non-head queue items!
    await setter({ threadId, roleSlug: ARCHITECT.slug });
    await executeOfficialRoleRequest({
      method: "thread/queue/add",
      params: { threadId, input: [{ type: "text", text: "First queued" }] },
      options: null,
      compactions,
      repository,
      roles: { get: async (slug) => roleMap.get(slug) ?? null },
      replay,
      request: runOfficial,
    });
    await executeOfficialRoleRequest({
      method: "thread/queue/add",
      params: { threadId, input: [{ type: "text", text: "Second queued" }] },
      options: null,
      compactions,
      repository,
      roles: { get: async (slug) => roleMap.get(slug) ?? null },
      replay,
      request: runOfficial,
    });
    // Only head carries Architect; second item is clean.
    expect(nativeQueue[0]?.input[0]?.text).toContain(roleSwitchInstructions(ARCHITECT));
    expect(nativeQueue[1]?.input[0]?.text).toBe("Second queued");

    // Reorder [q-2, q-1] moves Architect onto q-2 and strips q-1 in native Codex queue.
    const [firstId, secondId] = [nativeQueue[0]!.id, nativeQueue[1]!.id];
    await executeOfficialRoleRequest({
      method: "thread/queue/reorder",
      params: { threadId, queuedSubmissionIds: [secondId, firstId] },
      options: null,
      compactions,
      repository,
      roles: { get: async (slug) => roleMap.get(slug) ?? null },
      replay,
      request: runOfficial,
    });
    expect(nativeQueue[0]?.id).toBe(secondId);
    expect(nativeQueue[0]?.input[0]?.text).toContain(roleSwitchInstructions(ARCHITECT));
    expect(nativeQueue[1]?.input[0]?.text).toBe("First queued");

    // Clearing role replaces head (q-2) with clear envelope and guarantees q-1 stays completely clean!
    await setter({ threadId, roleSlug: null });
    expect(nativeQueue[0]?.input[0]?.text).toContain(roleClearInstructions());
    expect(nativeQueue[1]?.input[0]?.text).toBe("First queued");

    // Starting head q-2 delivers clear and clears pending override; q-1 then executes clean with no role!
    await executeOfficialRoleRequest({
      method: "thread/queue/start",
      params: { threadId, queuedSubmissionId: secondId },
      options: null,
      compactions,
      repository,
      roles: { get: async (slug) => roleMap.get(slug) ?? null },
      replay,
      request: runOfficial,
    });
    expect(compactions.token(threadId)).toBe(0);
    expect(nativeQueue).toHaveLength(1);
    expect(nativeQueue[0]?.input[0]?.text).toBe("First queued");
    unsubConsumed();
    await store.close();
  });

  it("handles post-delivery remove failure without losing clear semantics and allows retry after saveOfficialOverride failure", async () => {
    const threadId = "thr_official_io_edges";
    const roleMap = new Map<string, AgentRole>([[REVIEWER.slug, REVIEWER]]);
    let snapshot: ReturnType<typeof roleSnapshot> | null = null;
    let persistedOverride: { envelope: string; fresh: boolean } | undefined;
    let failNextSave = true;
    let failRemove = true;
    const compactions = new RoleCompactionTracker();

    const runSet = (roleSlug: string | null) =>
      setThreadRoleInPlace({
        threadId,
        roleSlug,
        getRole: async (slug) => roleMap.get(slug) ?? null,
        findExternal: async () => null,
        setExternalRole: async () => undefined,
        getOfficialSnapshot: async () => snapshot,
        replaceOfficialSnapshot: async (_id, next) => {
          snapshot = next;
        },
        getOfficialOverride: () => persistedOverride,
        saveOfficialOverride: async (_id, entry) => {
          if (failNextSave) {
            failNextSave = false;
            throw new Error("ENOSPC");
          }
          persistedOverride = entry;
        },
        removeOfficialOverride: async () => {
          if (failRemove) throw new Error("EIO");
          persistedOverride = undefined;
        },
        compactions,
        onUpdated: () => undefined,
      });

    // 1. If saveOfficialOverride fails, snapshot must NOT advance so retrying same slug succeeds.
    await expect(runSet(REVIEWER.slug)).rejects.toThrow("ENOSPC");
    expect(snapshot).toBeNull();
    expect(await runSet(REVIEWER.slug)).toEqual({ ok: true, roleSnapshot: roleSnapshot(REVIEWER) });
    expect(persistedOverride?.fresh).toBe(true);

    // 2. Confirmed send clears compactions, but disk remove fails -> persistedOverride still has fresh:true on disk.
    const prepared = await prepareOfficialRoleTurnStart({
      method: "turn/start",
      params: { threadId, input: [{ type: "text", text: "Hello" }] },
      compactions,
      getSnapshot: async () => snapshot,
      getRole: async (slug) => roleMap.get(slug) ?? null,
      getOfficialOverride: () => persistedOverride,
      removeOfficialOverride: async () => {
        if (failRemove) throw new Error("EIO");
        persistedOverride = undefined;
      },
    });
    expect(prepared?.params).toBeDefined();
    compactions.clear(threadId, prepared?.token);
    await new Promise((r) => setTimeout(r, 10));
    expect(persistedOverride?.fresh).toBe(true);
    expect(compactions.wasOverrideDelivered(threadId)).toBe(true);

    // Clearing the role now MUST treat Reviewer as already delivered and emit a clear envelope!
    failRemove = false;
    expect(await runSet(null)).toEqual({ ok: true, roleSnapshot: null });
    expect(persistedOverride?.envelope).toBe(roleClearInstructions());
    expect(persistedOverride?.fresh).toBe(false);
  });

  it("confirms queued role delivery across mid-queue compaction and clears replay tracking for subsequent busy queues", async () => {
    const dir = await makeTempDir();
    const store = new MappingStore({ directory: dir });
    await store.initialize();
    const repository = new ExternalThreadRepository(store);
    const replay = new OfficialRoleReplay(dir, () => undefined);
    const compactions = new RoleCompactionTracker();
    const threadId = "thr_queue_compact_confirm";
    const roleMap = new Map<string, AgentRole>([[REVIEWER.slug, REVIEWER]]);
    const unsub = replay.subscribeQueuedReceiptConsumed((id, sha, env) => {
      compactions.confirmQueuedDelivery(id, sha, env, repository);
    });
    const nativeQueue: Array<{ id: string; input: Array<{ type: string; text: string }> }> = [];
    const runOfficial = async (
      method: string,
      params: Record<string, unknown>,
      _b?: () => void,
      _id?: (id: string) => void,
      receipt?: Parameters<OfficialRoleReplay["response"]>[3],
    ) => {
      let resp: Record<string, unknown> = { result: {} };
      if (method === "thread/queue/add") {
        const item = {
          id: `q-${nativeQueue.length + 1}`,
          input: structuredClone(params.input) as Array<{ type: string; text: string }>,
        };
        nativeQueue.push(item);
        resp = { result: { queuedSubmission: structuredClone(item) } };
      } else if (method === "thread/queue/list") {
        resp = { result: { data: structuredClone(nativeQueue) } };
      } else if (method === "thread/queue/update") {
        const target = nativeQueue.find((e) => e.id === params.queuedSubmissionId);
        if (target) {
          target.input = structuredClone(params.input) as Array<{ type: string; text: string }>;
          resp = { result: { queuedSubmission: structuredClone(target) } };
        }
      }
      await replay.response(method, params as never, resp as never, receipt);
      return resp as never;
    };
    const setter = createHostThreadRoleSetter({
      roles: { get: async (slug) => roleMap.get(slug) ?? null },
      repository,
      liveExternal: new Map(),
      compactions,
      onUpdated: () => undefined,
    });

    // 1. Set Reviewer (fresh: true), enqueue Q1, then compact BEFORE Q1 executes.
    await setter({ threadId, roleSlug: REVIEWER.slug });
    await executeOfficialRoleRequest({
      method: "thread/queue/add",
      params: { threadId, input: [{ type: "text", text: "Queued before compaction" }] },
      options: null,
      compactions,
      repository,
      roles: { get: async (slug) => roleMap.get(slug) ?? null },
      replay,
      request: runOfficial,
    });
    expect(replay.hasQueuedEnvelope(threadId)).toBe(true);
    compactions.mark(threadId); // thread/compacted bumps token while keeping the same override

    // 2. Q1 auto-executes: delivery MUST confirm despite compaction bump, AND clear queued tracking.
    const rawQ1 = nativeQueue.shift()!.input[0]!.text;
    const turnParams = {
      threadId,
      turn: {
        id: "turn-after-compact",
        items: [{ type: "userMessage", content: [{ type: "text", text: rawQ1 }] }],
      },
    };
    expect(await replay.notification("turn/started", turnParams as never, () => undefined)).toBe(
      true,
    );
    expect(turnParams.turn.items[0]?.content[0]?.text).toBe("Queued before compaction");
    expect(compactions.token(threadId)).toBe(0);
    expect(compactions.override(threadId)).toBeUndefined();
    expect(replay.hasQueuedEnvelope(threadId)).toBe(false);
    await vi.waitFor(() => {
      expect(repository.getOfficialRoleOverride(threadId)).toBeUndefined();
    });

    // 3. After another compaction on a busy thread, a new queued message MUST receive Reviewer instructions.
    compactions.mark(threadId);
    await executeOfficialRoleRequest({
      method: "thread/queue/add",
      params: { threadId, input: [{ type: "text", text: "Queued after second compaction" }] },
      options: null,
      compactions,
      repository,
      roles: { get: async (slug) => roleMap.get(slug) ?? null },
      replay,
      request: runOfficial,
    });
    expect(nativeQueue[0]?.input[0]?.text).toContain(roleInstructions(REVIEWER));

    // 4. Clearing the role MUST emit a clear envelope because Reviewer was already delivered in step 2.
    await setter({ threadId, roleSlug: null });
    expect(repository.getOfficialRoleOverride(threadId)?.envelope).toBe(roleClearInstructions());
    expect(repository.getOfficialRoleOverride(threadId)?.fresh).toBe(false);

    unsub();
    await store.close();
  });

  it("confirms queued delivery after host reconstruction via persisted receipt envelope hash without clearing a newer override", async () => {
    const dir = await makeTempDir();
    const store1 = new MappingStore({ directory: dir });
    await store1.initialize();
    const repo1 = new ExternalThreadRepository(store1);
    const replay1 = new OfficialRoleReplay(dir, () => undefined);
    const compactions1 = new RoleCompactionTracker();
    const threadId = "thr_queue_rebuild";
    const roleMap = new Map<string, AgentRole>([
      [REVIEWER.slug, REVIEWER],
      [ARCHITECT.slug, ARCHITECT],
    ]);
    let rawQueuedText = "";
    const setter1 = createHostThreadRoleSetter({
      roles: { get: async (slug) => roleMap.get(slug) ?? null },
      repository: repo1,
      liveExternal: new Map(),
      compactions: compactions1,
      onUpdated: () => undefined,
    });
    await setter1({ threadId, roleSlug: REVIEWER.slug });
    await executeOfficialRoleRequest({
      method: "thread/queue/add",
      params: { threadId, input: [{ type: "text", text: "Surviving queued msg" }] },
      options: null,
      compactions: compactions1,
      repository: repo1,
      roles: { get: async (slug) => roleMap.get(slug) ?? null },
      replay: replay1,
      request: async (method, params, _b, _id, receipt) => {
        rawQueuedText = ((params.input as Array<{ text: string }>)[0]?.text ?? "") as string;
        const resp = {
          result: { queuedSubmission: { id: "q-1", input: structuredClone(params.input) } },
        };
        await replay1.response(method, params, resp as never, receipt);
        return resp as never;
      },
    });
    await store1.close();

    // Simulate Host reconstruction with fresh in-memory tracker & replay reading persisted disk state.
    const store2 = new MappingStore({ directory: dir });
    await store2.initialize();
    const repo2 = new ExternalThreadRepository(store2);
    const replay2 = new OfficialRoleReplay(dir, () => undefined);
    const compactions2 = new RoleCompactionTracker();
    let confirmedCount = 0;
    const unsub = replay2.subscribeQueuedReceiptConsumed((id, sha, env) => {
      if (compactions2.confirmQueuedDelivery(id, sha, env, repo2)) confirmedCount += 1;
    });

    const autoTurn = {
      threadId,
      turn: {
        id: "turn-after-rebuild",
        items: [{ type: "userMessage", content: [{ type: "text", text: rawQueuedText }] }],
      },
    };
    expect(await replay2.notification("turn/started", autoTurn as never, () => undefined)).toBe(
      true,
    );
    expect(autoTurn.turn.items[0]?.content[0]?.text).toBe("Surviving queued msg");
    expect(confirmedCount).toBe(1);
    await vi.waitFor(() => {
      expect(repo2.getOfficialRoleOverride(threadId)).toBeUndefined();
    });

    // Subsequent role clear MUST generate a clear envelope (Reviewer was delivered!).
    const setter2 = createHostThreadRoleSetter({
      roles: { get: async (slug) => roleMap.get(slug) ?? null },
      repository: repo2,
      liveExternal: new Map(),
      compactions: compactions2,
      onUpdated: () => undefined,
    });
    await setter2({ threadId, roleSlug: null });
    expect(repo2.getOfficialRoleOverride(threadId)?.envelope).toBe(roleClearInstructions());

    // Negative check: a stale receipt from Reviewer MUST NOT clear a newer Architect override.
    await setter2({ threadId, roleSlug: ARCHITECT.slug });
    const staleTurn = {
      threadId,
      turn: {
        id: "turn-stale-reviewer",
        items: [{ type: "userMessage", content: [{ type: "text", text: rawQueuedText }] }],
      },
    };
    expect(await replay2.notification("turn/started", staleTurn as never, () => undefined)).toBe(
      true,
    );
    expect(confirmedCount).toBe(1);
    expect(repo2.getOfficialRoleOverride(threadId)?.envelope).toBe(
      roleSwitchInstructions(ARCHITECT),
    );

    unsub();
    await store2.close();
  });

  it("reconciles queued official role envelopes on shared-host paths where officialRuntimeScope is mounted and skips when no official runtime exists", async () => {
    const dir = await makeTempDir();
    const store = new MappingStore({ directory: dir });
    await store.initialize();
    const repository = new ExternalThreadRepository(store);
    const replay = new OfficialRoleReplay(dir, () => undefined);
    const compactions = new RoleCompactionTracker();
    const threadId = "thr_shared_host_queue";
    const roleMap = new Map<string, AgentRole>([[REVIEWER.slug, REVIEWER]]);
    const nativeQueue: Array<{ id: string; input: Array<{ type: string; text: string }> }> = [];
    const seenMethods: string[] = [];
    let prepareCalls = 0;

    const requestOfficial = async (
      method: string,
      params: Record<string, unknown>,
      _b?: () => void,
      _id?: (id: string) => void,
      receipt?: Parameters<OfficialRoleReplay["response"]>[3],
    ) => {
      seenMethods.push(method);
      let resp: Record<string, unknown> = { result: {} };
      if (method === "thread/queue/add") {
        const item = {
          id: `q-${nativeQueue.length + 1}`,
          input: structuredClone(params.input) as Array<{ type: string; text: string }>,
        };
        nativeQueue.push(item);
        resp = { result: { queuedSubmission: structuredClone(item) } };
      } else if (method === "thread/queue/list") {
        resp = { result: { data: structuredClone(nativeQueue) } };
      } else if (method === "thread/queue/update") {
        const target = nativeQueue.find((e) => e.id === params.queuedSubmissionId);
        if (target) {
          target.input = structuredClone(params.input) as Array<{ type: string; text: string }>;
          resp = { result: { queuedSubmission: structuredClone(target) } };
        }
      }
      await replay.response(method, params as never, resp as never, receipt);
      return resp as never;
    };

    // Simulates shared-host-service.ts: externalOnly: true + officialRuntimeScope mounted => hasOfficialRuntime: true.
    const sharedBridge = createOfficialRoleBridge({
      hasOfficialRuntime: true,
      prepareOfficial: async () => {
        prepareCalls += 1;
      },
      compactions,
      repository,
      roles: { get: async (slug) => roleMap.get(slug) ?? null },
      getReplay: () => replay,
      isThreadLive: () => false, // Even if activeThreadIds lags, hasQueuedEnvelope triggers sync.
      requestOfficial,
      parseFrame: (buf) => JSON.parse(buf.toString("utf8")),
      encodeFrame: (obj) => Buffer.from(JSON.stringify(obj), "utf8"),
      pendingTurnStarts: new Map(),
    });
    const setter = createHostThreadRoleSetter({
      roles: { get: async (slug) => roleMap.get(slug) ?? null },
      repository,
      liveExternal: new Map(),
      compactions,
      syncOfficialQueue: (id) => sharedBridge.syncQueued(id, undefined, true),
      onUpdated: () => undefined,
    });

    await setter({ threadId, roleSlug: REVIEWER.slug });
    await sharedBridge.executeRequest(
      "thread/queue/add",
      { threadId, input: [{ type: "text", text: "Web queued prompt" }] },
      null,
    );
    expect(nativeQueue[0]?.input[0]?.text).toContain(roleInstructions(REVIEWER));

    // Clearing the undelivered role in Web/SharedHost MUST strip the stale Reviewer envelope from q-1!
    await setter({ threadId, roleSlug: null });
    expect(prepareCalls).toBeGreaterThanOrEqual(1);
    expect(seenMethods).toContain("thread/queue/list");
    expect(seenMethods).toContain("thread/queue/update");
    expect(nativeQueue[0]?.input[0]?.text).toBe("Web queued prompt");

    // When no official runtime is mounted (hasOfficialRuntime: false), syncQueued is a no-op.
    const callsBefore = seenMethods.length;
    const noOfficialBridge = createOfficialRoleBridge({
      hasOfficialRuntime: false,
      compactions,
      repository,
      roles: { get: async (slug) => roleMap.get(slug) ?? null },
      getReplay: () => replay,
      isThreadLive: () => true,
      requestOfficial,
      parseFrame: (buf) => JSON.parse(buf.toString("utf8")),
      encodeFrame: (obj) => Buffer.from(JSON.stringify(obj), "utf8"),
      pendingTurnStarts: new Map(),
    });
    await noOfficialBridge.syncQueued(threadId, undefined, true);
    expect(seenMethods.length).toBe(callsBefore);

    await store.close();
  });

  it("preserves prior-role delivery semantics when a superseded queued role executes early and ignores non-live history replay", async () => {
    const dir = await makeTempDir();
    const store = new MappingStore({ directory: dir });
    await store.initialize();
    const repository = new ExternalThreadRepository(store);
    const replay = new OfficialRoleReplay(dir, () => undefined);
    const compactions = new RoleCompactionTracker();
    const threadId = "thr_superseded_early_exec";
    const roleMap = new Map<string, AgentRole>([
      [REVIEWER.slug, REVIEWER],
      [ARCHITECT.slug, ARCHITECT],
    ]);
    let consumedEvents = 0;
    const unsub = replay.subscribeQueuedReceiptConsumed((id, sha, env) => {
      consumedEvents += 1;
      compactions.confirmQueuedDelivery(id, sha, env, repository);
    });

    const setter = createHostThreadRoleSetter({
      roles: { get: async (slug) => roleMap.get(slug) ?? null },
      repository,
      liveExternal: new Map(),
      compactions,
      onUpdated: () => undefined,
    });

    // 1. Set Reviewer (fresh: true) and queue Q1 carrying Reviewer.
    await setter({ threadId, roleSlug: REVIEWER.slug });
    let rawQueuedA = "";
    await executeOfficialRoleRequest({
      method: "thread/queue/add",
      params: { threadId, input: [{ type: "text", text: "Early queued A" }] },
      options: null,
      compactions,
      repository,
      roles: { get: async (slug) => roleMap.get(slug) ?? null },
      replay,
      request: async (method, params, _b, _id, receipt) => {
        rawQueuedA = ((params.input as Array<{ text: string }>)[0]?.text ?? "") as string;
        const resp = {
          result: { queuedSubmission: { id: "q-1", input: structuredClone(params.input) } },
        };
        await replay.response(method, params, resp as never, receipt);
        return resp as never;
      },
    });

    // 2. Non-live history replay (thread/read) strips the text for display WITHOUT triggering delivery confirmation!
    const historyResp = {
      result: {
        thread: {
          id: threadId,
          turns: [
            {
              id: "turn-history-read",
              items: [{ type: "userMessage", content: [{ type: "text", text: rawQueuedA }] }],
            },
          ],
        },
      },
    };
    expect(await replay.response("thread/read", { threadId } as never, historyResp as never)).toBe(
      true,
    );
    expect(historyResp.result.thread.turns[0]?.items[0]?.content[0]?.text).toBe("Early queued A");
    expect(consumedEvents).toBe(0);
    expect(compactions.override(threadId)?.fresh).toBe(true);

    // 3. Switch to Architect (fresh: true) while Q1 (carrying Reviewer) races and auto-executes BEFORE queue sync strips it.
    await setter({ threadId, roleSlug: ARCHITECT.slug });
    expect(compactions.override(threadId)?.fresh).toBe(true);
    const earlyAutoTurn = {
      threadId,
      turn: {
        id: "turn-early-a",
        items: [{ type: "userMessage", content: [{ type: "text", text: rawQueuedA }] }],
      },
    };
    expect(await replay.notification("turn/started", earlyAutoTurn as never, () => undefined)).toBe(
      true,
    );
    expect(consumedEvents).toBe(1);
    // Architect override MUST stay pending (not cleared by A's receipt), AND flip fresh -> false!
    expect(compactions.override(threadId)?.envelope).toBe(roleInstructions(ARCHITECT));
    expect(compactions.override(threadId)?.fresh).toBe(false);
    await vi.waitFor(() => {
      expect(repository.getOfficialRoleOverride(threadId)?.fresh).toBe(false);
    });

    // 4. Clearing Architect MUST now generate a clear envelope because Reviewer WAS delivered to the model!
    await setter({ threadId, roleSlug: null });
    expect(repository.getOfficialRoleOverride(threadId)?.envelope).toBe(roleClearInstructions());
    expect(repository.getOfficialRoleOverride(threadId)?.fresh).toBe(false);

    unsub();
    await store.close();
  });
});
