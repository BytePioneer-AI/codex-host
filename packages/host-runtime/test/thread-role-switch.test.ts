import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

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
  prepareOfficialRoleTurnStart,
  roleClearInstructions,
  roleInstructions,
  roleSnapshot,
  roleSwitchInstructions,
  setThreadRoleInPlace,
} from "../src/role-threads.js";
import { handleRoleRequest } from "../src/roles-host.js";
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
    await store.consumePendingInjectedText(threadId, 2, {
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
  });
});
