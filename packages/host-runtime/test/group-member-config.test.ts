import { describe, expect, it, vi } from "vitest";
import {
  groupRoomSchema,
  harnessInspectionSchema,
  type GroupMember,
  type GroupRoom,
  type HarnessId,
  type HarnessModelCatalog,
} from "@codexhost/shared-contracts";
import { DelegationControlError } from "../src/delegation-types.js";
import {
  createCachedMemberHarnessInspector,
  inspectGroupMembersConfig,
  updateGroupMemberConfig,
  type GroupMemberConfigAccess,
} from "../src/group-member-config.js";

const ROOM_ID = "11111111-1111-4111-8111-111111111111";
const MEMBER_CODEX_ID = "22222222-2222-4222-8222-222222222221";
const MEMBER_CODEX_2_ID = "22222222-2222-4222-8222-222222222222";
const MEMBER_PI_ID = "22222222-2222-4222-8222-222222222223";
const MEMBER_REMOVED_ID = "22222222-2222-4222-8222-222222222224";
const CREATED_AT = "2026-12-07T00:00:00.000Z";

function makeRoom(): GroupRoom {
  return groupRoomSchema.parse({
    roomId: ROOM_ID,
    title: "Test Room",
    defaultCwd: "/repo/main",
    unmentionedPolicy: "none",
    allowAgentMentions: true,
    maxAgentHops: 10,
    lastSeq: 0,
    rosterVersion: 1,
    memoryVersion: 0,
    humanEpoch: 0,
    relayPaused: false,
    pinned: false,
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    members: [
      {
        memberId: MEMBER_CODEX_ID,
        threadId: "thread-codex-1",
        handle: "lead",
        displayName: "Lead",
        harnessId: "codex",
        status: "active",
        joinedAtSeq: 0,
        lastDeliveredSeq: 0,
        lastRosterVersion: 0,
        createdAt: CREATED_AT,
      },
      {
        memberId: MEMBER_CODEX_2_ID,
        threadId: "thread-codex-2",
        handle: "reviewer",
        displayName: "Reviewer",
        harnessId: "codex",
        status: "active",
        joinedAtSeq: 0,
        lastDeliveredSeq: 0,
        lastRosterVersion: 0,
        createdAt: CREATED_AT,
      },
      {
        memberId: MEMBER_PI_ID,
        threadId: "thread-pi-1",
        handle: "designer",
        displayName: "Designer",
        harnessId: "pi",
        status: "active",
        joinedAtSeq: 0,
        lastDeliveredSeq: 0,
        lastRosterVersion: 0,
        createdAt: CREATED_AT,
      },
      {
        memberId: MEMBER_REMOVED_ID,
        threadId: "thread-removed",
        handle: "old",
        displayName: "Old",
        harnessId: "codex",
        status: "removed",
        joinedAtSeq: 0,
        lastDeliveredSeq: 0,
        lastRosterVersion: 0,
        createdAt: CREATED_AT,
      },
    ],
  });
}

const codexCatalog: HarnessModelCatalog = {
  models: [
    {
      ref: { id: "gpt-5.4" as never },
      label: "GPT-5.4",
      supportedThinkingOptionIds: ["low" as never, "high" as never],
    },
    {
      ref: { id: "gpt-5.3-codex" as never },
      label: "GPT-5.3 Codex",
      supportedThinkingOptionIds: ["medium" as never, "high" as never],
    },
  ],
  defaultModel: { id: "gpt-5.4" as never },
  thinkingOptions: [
    { id: "low" as never, label: "Low" },
    { id: "medium" as never, label: "Medium" },
    { id: "high" as never, label: "High" },
  ],
  defaultThinkingOptionId: "medium" as never,
};

const piCatalog: HarnessModelCatalog = {
  models: [{ ref: { id: "pi-pro" as never }, label: "Pi Pro" }],
  defaultModel: { id: "pi-pro" as never },
  thinkingOptions: [],
};

describe("group-member-config", () => {
  it("deduplicates harness inspections per (harnessId, cwd), skips removed members, and preserves per-harness permission semantics", async () => {
    const room = makeRoom();
    const inspectHarness = vi.fn(async (harnessId: HarnessId) => {
      if (harnessId === "codex") {
        return harnessInspectionSchema.parse({
          status: "ready",
          catalog: codexCatalog,
          permissionModes: {
            modes: [
              { id: ":workspace", label: "Default permissions" },
              { id: ":full-access", label: "Full access" },
            ],
            defaultModeId: ":workspace",
          },
          capabilities: {
            configuration: {
              selectModel: true,
              selectThinkingOption: true,
              selectPermissionMode: true,
              permissionModeScope: "live",
            },
            history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: true },
          },
        });
      }
      return harnessInspectionSchema.parse({
        status: "ready",
        catalog: piCatalog,
        capabilities: {
          configuration: {
            selectModel: true,
            selectThinkingOption: false,
            selectPermissionMode: false,
            permissionModeScope: "live",
          },
          history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
        },
      });
    });

    const inspectThread = vi.fn(async (member: GroupMember) => {
      if (member.memberId === MEMBER_CODEX_ID) {
        return {
          cwd: "/repo/main",
          effectiveModel: { id: "gpt-5.4" as never },
          effectiveThinkingOptionId: "high" as never,
          effectivePermissionModeId: ":workspace" as never,
          running: false,
        };
      }
      if (member.memberId === MEMBER_CODEX_2_ID) {
        return {
          cwd: "/repo/main",
          effectiveModel: { id: "gpt-5.3-codex" as never },
          effectiveThinkingOptionId: "medium" as never,
          effectivePermissionModeId: ":full-access" as never,
          running: true,
        };
      }
      return {
        cwd: "/repo/worktree-pi",
        effectiveModel: { id: "pi-pro" as never },
        running: false,
      };
    });

    const result = await inspectGroupMembersConfig(room, { inspectThread, inspectHarness });

    expect(result.roomId).toBe(ROOM_ID);
    expect(result.members.map((m) => m.memberId)).toEqual([
      MEMBER_CODEX_ID,
      MEMBER_CODEX_2_ID,
      MEMBER_PI_ID,
    ]);
    // Both Codex members share /repo/main -> inspected only once.
    expect(inspectHarness).toHaveBeenCalledTimes(2);
    expect(inspectHarness).toHaveBeenCalledWith("codex", "/repo/main");
    expect(inspectHarness).toHaveBeenCalledWith("pi", "/repo/worktree-pi");

    const piSnapshot = result.members.find((m) => m.memberId === MEMBER_PI_ID);
    expect(piSnapshot?.permissionModes).toBeUndefined();
    expect(piSnapshot?.capabilities?.selectPermissionMode).toBe(false);
    expect(piSnapshot?.cwd).toBe("/repo/worktree-pi");
  });

  it("isolates per-member thread inspection failures without failing the room", async () => {
    const room = makeRoom();
    const result = await inspectGroupMembersConfig(room, {
      inspectThread: async (member) => {
        if (member.memberId === MEMBER_PI_ID) {
          throw new Error("Session file missing");
        }
        return { cwd: "/repo/main", effectiveModel: { id: "gpt-5.4" as never }, running: false };
      },
      inspectHarness: async () =>
        harnessInspectionSchema.parse({
          status: "ready",
          catalog: codexCatalog,
          capabilities: {
            configuration: {
              selectModel: true,
              selectThinkingOption: true,
              selectPermissionMode: false,
              permissionModeScope: "live",
            },
            history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: true },
          },
        }),
    });

    const failed = result.members.find((m) => m.memberId === MEMBER_PI_ID);
    expect(failed?.error).toBe("Session file missing");
    const ok = result.members.find((m) => m.memberId === MEMBER_CODEX_ID);
    expect(ok?.error).toBeUndefined();
    expect(ok?.effectiveModel?.id).toBe("gpt-5.4");
  });

  it("rejects updates on busy members and applies model/thinking/permission updates sequentially when idle", async () => {
    const room = makeRoom();
    const makeAccess = (busy: boolean): GroupMemberConfigAccess => ({
      inspectThread: vi.fn(),
      inspectHarness: vi.fn(),
      isBusy: () => busy,
      selectModel: vi.fn(async (_threadId, model) => ({
        effectiveModel: model,
        effectiveThinkingOptionId: "medium" as never,
      })),
      selectThinking: vi.fn(async (_threadId, thinkingOptionId) => ({
        effectiveThinkingOptionId: thinkingOptionId as never,
      })),
      selectPermissionMode: vi.fn(async (_threadId, permissionModeId) => ({
        effectivePermissionModeId: permissionModeId as never,
      })),
    });

    await expect(
      updateGroupMemberConfig(
        room,
        { roomId: ROOM_ID, memberId: MEMBER_CODEX_ID, model: { id: "gpt-5.3-codex" as never } },
        makeAccess(true),
      ),
    ).rejects.toMatchObject({ code: "THREAD_BUSY" } satisfies Partial<DelegationControlError>);

    const idleAccess = makeAccess(false);
    const updated = await updateGroupMemberConfig(
      room,
      {
        roomId: ROOM_ID,
        memberId: MEMBER_CODEX_ID,
        model: { id: "gpt-5.3-codex" as never },
        thinkingOptionId: "high" as never,
        permissionModeId: ":full-access" as never,
      },
      idleAccess,
    );

    expect(updated).toEqual({
      roomId: ROOM_ID,
      memberId: MEMBER_CODEX_ID,
      threadId: "thread-codex-1",
      configuration: {
        effectiveModel: { id: "gpt-5.3-codex" },
        effectiveThinkingOptionId: "high",
        effectivePermissionModeId: ":full-access",
      },
    });
    expect(idleAccess.selectModel).toHaveBeenCalledTimes(1);
    expect(idleAccess.selectThinking).toHaveBeenCalledTimes(1);
    expect(idleAccess.selectPermissionMode).toHaveBeenCalledTimes(1);
  });

  it("skips selectThinking when selectModel returns incompatible availableThinkingOptions, while preserving direct thinking-only updates", async () => {
    const room = makeRoom();
    const selectThinking = vi.fn(async (_threadId: string, thinkingOptionId: string) => ({
      effectiveThinkingOptionId: thinkingOptionId as never,
    }));
    const access: GroupMemberConfigAccess = {
      inspectThread: vi.fn(async () => ({
        effectiveModel: { id: "gemini-2.5-pro" as never },
      })),
      inspectHarness: vi.fn(),
      isBusy: () => false,
      selectModel: vi.fn(async (_threadId, model) => ({
        effectiveModel: model,
        availableThinkingOptions: [],
      })),
      selectThinking,
      selectPermissionMode: vi.fn(),
    };

    const updated = await updateGroupMemberConfig(
      room,
      {
        roomId: ROOM_ID,
        memberId: MEMBER_CODEX_ID,
        model: { id: "orchestrator-neon" as never },
        thinkingOptionId: "high" as never,
      },
      access,
    );

    expect(updated.configuration).toEqual({
      effectiveModel: { id: "orchestrator-neon" },
      availableThinkingOptions: [],
    });
    expect(selectThinking).not.toHaveBeenCalled();

    // Explicit thinking-only update without model switch still calls selectThinking.
    await updateGroupMemberConfig(
      room,
      {
        roomId: ROOM_ID,
        memberId: MEMBER_CODEX_ID,
        thinkingOptionId: "high" as never,
      },
      access,
    );
    expect(selectThinking).toHaveBeenCalledTimes(1);
  });

  it("still forwards selectThinking errors when RPC passes the unchanged model with an unsupported thinkingOptionId", async () => {
    const room = makeRoom();
    const selectThinking = vi.fn(async () => {
      throw new Error("Thinking option 'high' is not supported for orchestrator-neon");
    });
    const access: GroupMemberConfigAccess = {
      inspectThread: vi.fn(async () => ({
        effectiveModel: { id: "orchestrator-neon" as never },
      })),
      inspectHarness: vi.fn(),
      isBusy: () => false,
      selectModel: vi.fn(async (_threadId, model) => ({
        effectiveModel: model,
        availableThinkingOptions: [],
      })),
      selectThinking,
      selectPermissionMode: vi.fn(),
    };

    await expect(
      updateGroupMemberConfig(
        room,
        {
          roomId: ROOM_ID,
          memberId: MEMBER_CODEX_ID,
          model: { id: "orchestrator-neon" as never },
          thinkingOptionId: "high" as never,
        },
        access,
      ),
    ).rejects.toThrow("Thinking option 'high' is not supported for orchestrator-neon");
    expect(selectThinking).toHaveBeenCalledTimes(1);
    expect(selectThinking).toHaveBeenCalledWith("thread-codex-1", "high");
  });

  it("does not skip selectThinking when inspectThread fails or omits effectiveModel", async () => {
    const room = makeRoom();
    const selectThinking = vi.fn(async () => {
      throw new Error("Thinking option 'high' is not supported for orchestrator-neon");
    });
    for (const inspectThread of [
      vi.fn(async () => ({})),
      vi.fn(async () => {
        throw new Error("inspect unavailable");
      }),
    ]) {
      selectThinking.mockClear();
      const access: GroupMemberConfigAccess = {
        inspectThread,
        inspectHarness: vi.fn(),
        isBusy: () => false,
        selectModel: vi.fn(async (_threadId, model) => ({
          effectiveModel: model,
          availableThinkingOptions: [],
        })),
        selectThinking,
        selectPermissionMode: vi.fn(),
      };
      await expect(
        updateGroupMemberConfig(
          room,
          {
            roomId: ROOM_ID,
            memberId: MEMBER_CODEX_ID,
            model: { id: "orchestrator-neon" as never },
            thinkingOptionId: "high" as never,
          },
          access,
        ),
      ).rejects.toThrow("Thinking option 'high' is not supported for orchestrator-neon");
      expect(selectThinking).toHaveBeenCalledTimes(1);
      expect(selectThinking).toHaveBeenCalledWith("thread-codex-1", "high");
    }
  });

  it("caches ready Harness inspections within TTL, coalesces concurrent calls, skips errors, and invalidates by harness", async () => {
    let clock = 1_000;
    let calls = 0;
    const inspect = vi.fn(async (harnessId: HarnessId, _cwd?: string) => {
      calls += 1;
      if (harnessId === ("pi" as HarnessId) && calls === 1) {
        return harnessInspectionSchema.parse({
          status: "error",
          error: { code: "unavailable", message: "transient", retryable: true },
        });
      }
      return harnessInspectionSchema.parse({
        status: "ready",
        catalog: { models: [{ ref: { id: "m1" }, label: "Model 1" }], thinkingOptions: [] },
        capabilities: {
          configuration: {
            selectModel: true,
            selectThinkingOption: false,
            selectPermissionMode: false,
          },
          history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
        },
      });
    });

    const cached = createCachedMemberHarnessInspector(inspect, { ttlMs: 10_000, now: () => clock });
    // Error results are not cached.
    await cached.inspect("pi" as HarnessId, "/repo");
    await cached.inspect("pi" as HarnessId, "/repo");
    expect(inspect).toHaveBeenCalledTimes(2);

    // Ready result is served from cache within TTL and coalesced when concurrent.
    const [a, b] = await Promise.all([
      cached.inspect("codex" as HarnessId, "/repo"),
      cached.inspect("codex" as HarnessId, "/repo"),
    ]);
    expect(a.status).toBe("ready");
    expect(b.status).toBe("ready");
    expect(inspect).toHaveBeenCalledTimes(3);

    await cached.inspect("codex" as HarnessId, "/repo");
    expect(inspect).toHaveBeenCalledTimes(3);

    // Explicit invalidation forces a fresh probe for that harness only.
    cached.invalidate("codex");
    await cached.inspect("codex" as HarnessId, "/repo");
    await cached.inspect("pi" as HarnessId, "/repo");
    expect(inspect).toHaveBeenCalledTimes(4);

    // TTL expiration refreshes automatically.
    clock += 10_001;
    await cached.inspect("codex" as HarnessId, "/repo");
    expect(inspect).toHaveBeenCalledTimes(5);
  });
});
