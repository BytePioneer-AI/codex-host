import { describe, expect, it } from "vitest";
import {
  hostThreadIdSchema,
  type GroupMember,
  type GroupMessage,
  type GroupRoom,
} from "@codexhost/shared-contracts";

import { prepareClientNativeThreadStart } from "../src/client-channel-host.js";
import { withoutInjectedText } from "../src/external-thread-side-chat.js";
import { packGroupContextWithImages } from "../src/group-context-packer.js";
import {
  formatSidebarBrowserPrompt,
  markGroupClientChannelRoom,
  mergeDeveloperInstructionsWithSidebarBrowserPrompt,
  prepareExternalTurnInjection,
  resolveGroupMemberSidebarBrowserPrompt,
  shouldInjectSidebarBrowserPrompt,
} from "../src/sidebar-browser-prompt.js";
import { sidebarBrowserSkillPath } from "../src/sidebar-browser-skill.js";

describe("sidebar-browser-prompt", () => {
  it("formats a single concise paragraph with all 4 elements and OS-native private skill path", () => {
    const posixPrompt = formatSidebarBrowserPrompt({
      dataDirectory: "/home/alice/.codexhost",
      platform: "linux",
    });
    expect(posixPrompt.includes("\n")).toBe(false);
    expect(posixPrompt).toContain("CodexHost-managed session");
    expect(posixPrompt).toContain("sidebar browser");
    expect(posixPrompt).toContain("Do not use it for static code reading");
    expect(posixPrompt).toContain("/home/alice/.codexhost/skills/codexhost-browser/SKILL.md");

    const winPrompt = formatSidebarBrowserPrompt({
      dataDirectory: "C:\\Users\\Alice\\.codexhost",
      platform: "win32",
    });
    expect(winPrompt).toContain(
      "C:\\Users\\Alice\\.codexhost\\skills\\codexhost-browser\\SKILL.md",
    );
  });

  it("enforces zero injection for official Desktop (origin === desktop) and delegated child Threads", () => {
    expect(shouldInjectSidebarBrowserPrompt({ origin: "desktop" })).toBe(false);
    expect(shouldInjectSidebarBrowserPrompt({ origin: "console" })).toBe(false);
    expect(shouldInjectSidebarBrowserPrompt({ origin: "delegation" })).toBe(false);
    expect(shouldInjectSidebarBrowserPrompt({ origin: "schedule" })).toBe(false);

    // Delegated child threads must never receive injection even when origin is client or group
    expect(shouldInjectSidebarBrowserPrompt({ origin: "client", isDelegatedChild: true })).toBe(
      false,
    );
    expect(shouldInjectSidebarBrowserPrompt({ origin: "client", parentThreadId: "parent-1" })).toBe(
      false,
    );
    expect(shouldInjectSidebarBrowserPrompt({ origin: "client", isSubagent: true })).toBe(false);
    expect(shouldInjectSidebarBrowserPrompt({ origin: "client", isEphemeral: true })).toBe(false);
    expect(shouldInjectSidebarBrowserPrompt({ origin: "client", isSideChat: true })).toBe(false);

    // ClientChannel interactive first turn is eligible
    expect(shouldInjectSidebarBrowserPrompt({ origin: "client" })).toBe(true);

    // Group rules: only local non-delegated members in ClientChannel-backed rooms
    expect(
      shouldInjectSidebarBrowserPrompt({
        origin: "group",
        allowGroupPrompt: true,
        isRemoteMember: false,
        isDelegatedChild: false,
      }),
    ).toBe(true);
    expect(
      shouldInjectSidebarBrowserPrompt({
        origin: "group",
        allowGroupPrompt: false,
        isRemoteMember: false,
      }),
    ).toBe(false);
    expect(
      shouldInjectSidebarBrowserPrompt({
        origin: "group",
        allowGroupPrompt: true,
        isRemoteMember: true,
      }),
    ).toBe(false);
    expect(
      shouldInjectSidebarBrowserPrompt({
        origin: "group",
        allowGroupPrompt: true,
        isDelegatedChild: true,
      }),
    ).toBe(false);
  });

  it("injects Turn-1 external Harness prefix only for origin === client and strips it cleanly on replay", async () => {
    const threadId = hostThreadIdSchema.parse("ext-thread-1");
    const env = { CODEXHOST_DATA_DIR: "/tmp/ch-data-prompt" };
    const expectedPath = sidebarBrowserSkillPath({ environment: env });

    // Desktop origin: 0 injection
    const desktopResult = await prepareExternalTurnInjection({
      stored: { turnMappings: [], injectedTurnPrefixes: [] } as never,
      text: "Check the login page",
      hideInput: false,
      origin: "desktop",
      threadId,
      threadTurnsLength: 0,
      hasDelegationParent: async () => false,
      environment: env,
    });
    expect(desktopResult.text).toBe("Check the login page");
    expect(desktopResult.prefix).toBeUndefined();

    // Delegated child: 0 injection even if origin were client
    const delegatedResult = await prepareExternalTurnInjection({
      stored: { turnMappings: [], injectedTurnPrefixes: [] } as never,
      text: "Check the login page",
      hideInput: false,
      origin: "client",
      threadId,
      threadTurnsLength: 0,
      hasDelegationParent: async () => true,
      environment: env,
    });
    expect(delegatedResult.text).toBe("Check the login page");
    expect(delegatedResult.prefix).toBeUndefined();

    // ClientChannel Turn 1: injects and strips via InjectedTurnPrefix
    const clientTurn1 = await prepareExternalTurnInjection({
      stored: { turnMappings: [], injectedTurnPrefixes: [] } as never,
      text: "Check the login page",
      hideInput: false,
      origin: "client",
      threadId,
      threadTurnsLength: 0,
      hasDelegationParent: async () => false,
      environment: env,
    });
    expect(clientTurn1.text).toContain(expectedPath);
    expect(clientTurn1.text).toContain("Check the login page");
    expect(clientTurn1.prefix).toBeDefined();
    expect(clientTurn1.through).toBe(0);

    const stripped = withoutInjectedText([{ type: "text", text: clientTurn1.text }], {
      hostTurnId: "turn-1" as never,
      ...clientTurn1.prefix!,
    });
    expect(stripped).toEqual([{ type: "text", text: "Check the login page" }]);

    // Turn 2: 0 injection
    const clientTurn2 = await prepareExternalTurnInjection({
      stored: { turnMappings: [], injectedTurnPrefixes: [{ hostTurnId: "turn-1" }] } as never,
      text: "Follow up question",
      hideInput: false,
      origin: "client",
      threadId,
      threadTurnsLength: 1,
      hasDelegationParent: async () => false,
      environment: env,
    });
    expect(clientTurn2.text).toBe("Follow up question");
    expect(clientTurn2.prefix).toBeUndefined();
  });

  it("injects into native Codex developerInstructions for ClientChannel thread/start only", async () => {
    const env = { CODEXHOST_DATA_DIR: "/tmp/ch-native-prompt" };
    const expectedPath = sidebarBrowserSkillPath({ environment: env });

    const prepared = await prepareClientNativeThreadStart(
      { cwd: "/tmp", developerInstructions: "<codexhost_role>Role text</codexhost_role>" },
      env,
    );
    expect(prepared.error).toBeUndefined();
    const instructions = String(prepared.params?.developerInstructions ?? "");
    expect(instructions).toContain("<codexhost_role>Role text</codexhost_role>");
    expect(instructions).toContain(expectedPath);

    // Ephemeral threads get 0 injection
    const ephemeral = await prepareClientNativeThreadStart({ cwd: "/tmp", ephemeral: true }, env);
    expect(ephemeral.params?.developerInstructions).toBeUndefined();

    // Idempotent merge avoids duplicating prompt
    const prompt = formatSidebarBrowserPrompt({ environment: env });
    expect(mergeDeveloperInstructionsWithSidebarBrowserPrompt(instructions, prompt)).toBe(
      instructions,
    );
  });

  it("gates Group Chat rulesBlock prompt to local non-delegated ClientChannel rooms only", async () => {
    const owner = {};
    const dataDir = "/tmp/ch-group-prompt";
    const localThreadId = hostThreadIdSchema.parse("member-thread-1");
    const delegatedThreadId = hostThreadIdSchema.parse("member-thread-delegated");
    const store = {
      getDelegationByChild: async (id: string) =>
        id === delegatedThreadId ? { delegationId: "d1" } : null,
    };

    // Unmarked (Desktop) room -> 0 injection
    const desktopPrompt = await resolveGroupMemberSidebarBrowserPrompt(
      owner,
      "room-desktop",
      { threadId: localThreadId },
      { store, dataDir },
    );
    expect(desktopPrompt).toBeUndefined();

    // Marked (ClientChannel) room -> injects for local non-delegated member
    markGroupClientChannelRoom(owner, "room-client");
    const clientPrompt = await resolveGroupMemberSidebarBrowserPrompt(
      owner,
      "room-client",
      { threadId: localThreadId },
      { store, dataDir },
    );
    expect(clientPrompt).toContain(sidebarBrowserSkillPath({ dataDirectory: dataDir }));

    // Delegated child member in ClientChannel room -> 0 injection
    const delegatedPrompt = await resolveGroupMemberSidebarBrowserPrompt(
      owner,
      "room-client",
      { threadId: delegatedThreadId },
      { store, dataDir },
    );
    expect(delegatedPrompt).toBeUndefined();

    // Remote member in ClientChannel room -> 0 injection
    const remotePrompt = await resolveGroupMemberSidebarBrowserPrompt(
      owner,
      "room-client",
      { threadId: localThreadId, hostId: "remote-peer:peer-1" },
      { store, dataDir },
    );
    expect(remotePrompt).toBeUndefined();

    // Verify packGroupContextWithImages embeds prompt in local first-wake rulesBlock only
    const member: GroupMember = {
      memberId: "m1",
      handle: "dev",
      displayName: "Dev",
      harnessId: "codex" as never,
      threadId: localThreadId,
      status: "active",
      joinedAtSeq: 0,
      lastDeliveredSeq: 0,
      lastRosterVersion: 0,
      lastMemoryVersion: 0,
      createdAt: "2026-01-01T00:00:00Z",
    };
    const room: GroupRoom = {
      roomId: "room-client",
      title: "Frontend QA",
      defaultCwd: "/tmp",
      members: [member],
      rosterVersion: 1,
      memoryVersion: 0,
      latestSeq: 1,
      unmentionedPolicy: "none",
      allowAgentMentions: true,
      maxAgentHops: 8,
      humanEpoch: 1,
      relayPaused: false,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    };
    const msg: GroupMessage = {
      seq: 1,
      roomId: "room-client",
      senderType: "user",
      senderName: "User",
      content: "Check the page",
      createdAt: "2026-01-01T00:00:01Z",
    };

    const packedWithPrompt = packGroupContextWithImages(room, member, [msg], {
      sidebarBrowserPrompt: clientPrompt,
    });
    expect(packedWithPrompt.context).toContain(sidebarBrowserSkillPath({ dataDirectory: dataDir }));

    const packedWithoutPrompt = packGroupContextWithImages(room, member, [msg]);
    expect(packedWithoutPrompt.context).not.toContain("codexhost-browser");

    // Subsequent wake (lastRosterVersion > 0) does not re-inject rulesBlock
    const packedSecondWake = packGroupContextWithImages(
      room,
      { ...member, lastRosterVersion: 1 },
      [msg],
      { sidebarBrowserPrompt: clientPrompt },
    );
    expect(packedSecondWake.context).not.toContain("codexhost-browser");
  });
});
