import { describe, expect, it } from "vitest";
import {
  GROUPS_CREATE_METHOD,
  GROUPS_GET_METHOD,
  GROUPS_POST_MESSAGE_METHOD,
  GROUPS_READ_MESSAGES_METHOD,
  harnessIdSchema,
  hostThreadIdSchema,
  hostTurnIdSchema,
  type GroupMember,
  type GroupMessage,
  type GroupRoom,
} from "@codexhost/shared-contracts";

import { prepareClientNativeThreadStart } from "../src/client-channel-host.js";
import { projectExternalTurn } from "../src/external-subagent-threads.js";
import {
  withInjectedText,
  withoutInjectedText,
  withoutMatchingInjectedText,
} from "../src/external-thread-side-chat.js";
import { packGroupContextWithImages } from "../src/group-context-packer.js";
import { handleGroupRoomRequest, type GroupRoomRpc } from "../src/group-room-requests.js";
import { HOST_SKILLS_PROMPT_HEADER, formatHostSkillsPrompt } from "../src/host-skills-prompt.js";
import {
  formatSidebarBrowserPrompt,
  isGroupClientChannelRoom,
  markGroupClientChannelRoom,
  mergeDeveloperInstructionsWithSidebarBrowserPrompt,
  prepareExternalTurnInjection,
  resolveGroupMemberSidebarBrowserPrompt,
  shouldInjectSidebarBrowserPrompt,
} from "../src/sidebar-browser-prompt.js";
import { sidebarBrowserSkillPath } from "../src/sidebar-browser-skill.js";
import { roleThreadDeveloperInstructions } from "../src/ui-cards-host-bridge.js";
import { uiCardsSkillPath } from "../src/ui-cards-skill.js";

describe("sidebar-browser-prompt", () => {
  it("formats a unified <codexhost_skills> block for single or dual skills with OS-native private paths", () => {
    expect(formatHostSkillsPrompt({ uiCards: false, sidebarBrowser: false })).toBeUndefined();

    const posixBrowserOnly = formatSidebarBrowserPrompt({
      dataDirectory: "/home/alice/.codexhost",
      platform: "linux",
    });
    expect(posixBrowserOnly.startsWith("<codexhost_skills>\n")).toBe(true);
    expect(posixBrowserOnly.endsWith("\n</codexhost_skills>")).toBe(true);
    expect(posixBrowserOnly).toContain(HOST_SKILLS_PROMPT_HEADER);
    expect(posixBrowserOnly).toContain(
      "- codexhost-browser (/home/alice/.codexhost/skills/codexhost-browser/SKILL.md):",
    );
    expect(posixBrowserOnly).toContain(
      "Prefer this built-in sidebar browser over external browser tools",
    );
    expect(posixBrowserOnly).toContain("deferring to project AGENTS.md and user preferences");
    expect(posixBrowserOnly).toContain(
      "Not for static code reading, CLI/unit tests, or simple HTTP requests.",
    );
    expect(posixBrowserOnly).not.toContain("codexhost-ui");
    expect(posixBrowserOnly).not.toContain("<codexhost_browser>");

    const posixBoth = formatHostSkillsPrompt({
      uiCards: true,
      sidebarBrowser: true,
      dataDirectory: "/home/alice/.codexhost",
      platform: "linux",
    })!;
    expect(posixBoth.match(/<codexhost_skills>/gu)).toHaveLength(1);
    expect(posixBoth.match(/<\/codexhost_skills>/gu)).toHaveLength(1);
    expect(posixBoth).toContain(HOST_SKILLS_PROMPT_HEADER);
    expect(posixBoth).toContain(
      "- codexhost-ui (/home/alice/.codexhost/skills/codexhost-ui/SKILL.md):",
    );
    expect(posixBoth).toContain(
      "- codexhost-browser (/home/alice/.codexhost/skills/codexhost-browser/SKILL.md):",
    );

    const winBoth = formatHostSkillsPrompt({
      uiCards: true,
      sidebarBrowser: true,
      dataDirectory: "C:\\Users\\Alice\\.codexhost",
      platform: "win32",
    })!;
    expect(winBoth).toContain(
      "- codexhost-ui (C:\\Users\\Alice\\.codexhost\\skills\\codexhost-ui\\SKILL.md):",
    );
    expect(winBoth).toContain(
      "- codexhost-browser (C:\\Users\\Alice\\.codexhost\\skills\\codexhost-browser\\SKILL.md):",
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

  it("injects a single Turn-1 <codexhost_skills> prefix for external Harnesses and strips it cleanly on replay", async () => {
    const threadId = hostThreadIdSchema.parse("ext-thread-1");
    const env = { CODEXHOST_DATA_DIR: "/home/alice/.codexhost-prompt" };
    const expectedBrowserPath = sidebarBrowserSkillPath({ environment: env });
    const expectedUiPath = uiCardsSkillPath({ environment: env });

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

    // Delegated child: 0 browser injection even if origin were client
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

    // Side Chat / ephemeral / subagent: 0 browser injection
    const sideChatResult = await prepareExternalTurnInjection({
      stored: {
        turnMappings: [],
        injectedTurnPrefixes: [],
        attachedToThreadId: "parent-thread",
      } as never,
      text: "Side question",
      hideInput: false,
      allowUiCards: true,
      origin: "client",
      threadId,
      threadTurnsLength: 0,
      hasDelegationParent: async () => false,
      environment: env,
    });
    expect(sideChatResult.text).toContain(expectedUiPath);
    expect(sideChatResult.text).not.toContain("codexhost-browser");

    const ephemeralResult = await prepareExternalTurnInjection({
      stored: { turnMappings: [], injectedTurnPrefixes: [], ephemeral: true } as never,
      text: "Quick check",
      hideInput: false,
      origin: "client",
      threadId,
      threadTurnsLength: 0,
      hasDelegationParent: async () => false,
      environment: env,
    });
    expect(ephemeralResult.text).toBe("Quick check");
    expect(ephemeralResult.prefix).toBeUndefined();

    const subagentResult = await prepareExternalTurnInjection({
      stored: {
        turnMappings: [],
        injectedTurnPrefixes: [],
        subagent: { parentThreadId: "p1" },
      } as never,
      text: "Subagent work",
      hideInput: false,
      allowUiCards: true,
      origin: "client",
      threadId,
      threadTurnsLength: 0,
      hasDelegationParent: async () => false,
      environment: env,
    });
    expect(subagentResult.text).toBe("Subagent work");
    expect(subagentResult.prefix).toBeUndefined();

    // ClientChannel Turn 1 with both UI cards and sidebar browser: ONE unified `<codexhost_skills>` block
    const clientBoth = await prepareExternalTurnInjection({
      stored: { turnMappings: [], injectedTurnPrefixes: [] } as never,
      text: "Check the login page",
      hideInput: false,
      allowUiCards: true,
      origin: "client",
      threadId,
      threadTurnsLength: 0,
      hasDelegationParent: async () => false,
      environment: env,
    });
    expect(clientBoth.text.match(/<codexhost_skills>/gu)).toHaveLength(1);
    expect(clientBoth.text.match(/<\/codexhost_skills>/gu)).toHaveLength(1);
    expect(clientBoth.text).not.toContain("<codexhost_ui>");
    expect(clientBoth.text).not.toContain("<codexhost_browser>");
    expect(clientBoth.text).toContain(expectedUiPath);
    expect(clientBoth.text).toContain(expectedBrowserPath);
    expect(clientBoth.text).toContain("Check the login page");
    expect(clientBoth.prefix).toBeDefined();
    expect(clientBoth.through).toBe(0);

    const strippedBoth = withoutInjectedText([{ type: "text", text: clientBoth.text }], {
      hostTurnId: "turn-1" as never,
      ...clientBoth.prefix!,
    });
    expect(strippedBoth).toEqual([{ type: "text", text: "Check the login page" }]);

    // ClientChannel Turn 1 with browser only: ONE `<codexhost_skills>` block without UI cards
    const clientBrowserOnly = await prepareExternalTurnInjection({
      stored: { turnMappings: [], injectedTurnPrefixes: [] } as never,
      text: "Check the login page",
      hideInput: false,
      origin: "client",
      threadId,
      threadTurnsLength: 0,
      hasDelegationParent: async () => false,
      environment: env,
    });
    expect(clientBrowserOnly.text.match(/<codexhost_skills>/gu)).toHaveLength(1);
    expect(clientBrowserOnly.text).toContain(expectedBrowserPath);
    expect(clientBrowserOnly.text).not.toContain("codexhost-ui");
    expect(clientBrowserOnly.prefix).toBeDefined();

    // Turn 2: 0 injection
    const clientTurn2 = await prepareExternalTurnInjection({
      stored: { turnMappings: [], injectedTurnPrefixes: [{ hostTurnId: "turn-1" }] } as never,
      text: "Follow up question",
      hideInput: false,
      allowUiCards: true,
      origin: "client",
      threadId,
      threadTurnsLength: 1,
      hasDelegationParent: async () => false,
      environment: env,
    });
    expect(clientTurn2.text).toBe("Follow up question");
    expect(clientTurn2.prefix).toBeUndefined();
  });

  it("merges a single <codexhost_skills> block into native Codex developerInstructions without duplicating Role threads", async () => {
    const env = { CODEXHOST_DATA_DIR: "/home/alice/.codexhost-native" };
    const expectedUiPath = uiCardsSkillPath({ environment: env });
    const expectedBrowserPath = sidebarBrowserSkillPath({ environment: env });
    const roleEnvelope = '<codexhost_role slug="qa" name="QA">\nRole text\n</codexhost_role>';

    // Simulate the `#startOfficialRoleThread` -> `roleThreadDeveloperInstructions` -> `prepareClientNativeThreadStart` chain
    const withRoleAndUi = roleThreadDeveloperInstructions(undefined, roleEnvelope, true, env);
    const prepared = await prepareClientNativeThreadStart(
      { cwd: "/workspace", developerInstructions: withRoleAndUi },
      env,
    );
    expect(prepared.error).toBeUndefined();
    const instructions = String(prepared.params?.developerInstructions ?? "");
    const expectedCombined = `${roleEnvelope}\n\n${formatHostSkillsPrompt({
      uiCards: true,
      sidebarBrowser: true,
      artifacts: true,
      environment: env,
    })}`;
    expect(instructions).toBe(expectedCombined);
    expect(instructions.match(/<codexhost_skills>/gu)).toHaveLength(1);
    expect(instructions.match(/codexhost-ui \(/gu)).toHaveLength(1);
    expect(instructions.match(/codexhost-browser \(/gu)).toHaveLength(1);
    expect(instructions.match(/codexhost-artifacts \(/gu)).toHaveLength(1);
    expect(instructions).toContain(expectedUiPath);
    expect(instructions).toContain(expectedBrowserPath);
    expect(instructions).not.toContain("<codexhost_ui>");
    expect(instructions).not.toContain("<codexhost_browser>");

    // Non-client Role threads keep UI cards isolated (or omitted when allowUiCards is false) and never receive browser prompt
    const desktopRole = roleThreadDeveloperInstructions(undefined, roleEnvelope, false, env);
    expect(desktopRole).toBe(roleEnvelope);

    // Ephemeral threads get 0 injection
    const ephemeral = await prepareClientNativeThreadStart(
      { cwd: "/workspace", ephemeral: true },
      env,
    );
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
    expect(packedWithPrompt.context).toContain("Sidebar browser: read ");
    expect(packedWithPrompt.context).toContain("silently (without announcing it)");
    expect(packedWithPrompt.context).toContain(sidebarBrowserSkillPath({ dataDirectory: dataDir }));
    expect(packedWithPrompt.context).not.toContain("This CodexHost-managed session");
    expect(packedWithPrompt.context).not.toContain("<codexhost_browser>");

    // Preserve literal special characters like `&` and angle brackets without XML escaping
    const ampDataDir = "/home/alice/R&D-ch-group-prompt";
    const ampPrompt = await resolveGroupMemberSidebarBrowserPrompt(
      owner,
      "room-client",
      { threadId: localThreadId },
      { store, dataDir: ampDataDir },
    );
    const packedWithAmpPrompt = packGroupContextWithImages(room, member, [msg], {
      sidebarBrowserPrompt: ampPrompt,
    });
    expect(packedWithAmpPrompt.context).toContain(
      sidebarBrowserSkillPath({ dataDirectory: ampDataDir }),
    );
    expect(packedWithAmpPrompt.context).not.toContain("&amp;");
    expect(packedWithAmpPrompt.context).not.toContain("&lt;");
    expect(packedWithAmpPrompt.context).not.toContain("&gt;");

    const packedWithoutPrompt = packGroupContextWithImages(room, member, [msg]);
    expect(packedWithoutPrompt.context).not.toContain("codexhost-browser");
    expect(packedWithoutPrompt.context).not.toContain("Sidebar browser:");

    // Subsequent wake (lastRosterVersion > 0) does not re-inject even when forceRules is true after compaction
    const packedSecondWake = packGroupContextWithImages(
      room,
      { ...member, lastRosterVersion: 1 },
      [msg],
      { sidebarBrowserPrompt: clientPrompt, forceRules: true },
    );
    expect(packedSecondWake.context).toContain("Public group chat:");
    expect(packedSecondWake.context).not.toContain("codexhost-browser");
  });

  it("marks Group Rooms only on ClientChannel write/trigger requests (never read-only) and fails closed on delegation lookup errors", async () => {
    const roomId = "11111111-1111-4111-8111-111111111111";
    const createdRoomId = "22222222-2222-4222-8222-222222222222";
    const fakeGroups = {
      get: async () => ({ room: { roomId }, messages: [], hasMore: false }),
      read: async () => ({ messages: [], hasMore: false }),
      post: async () => ({ message: { seq: 1 }, awakenedMemberIds: [] }),
      create: async () => ({ room: { roomId: createdRoomId } }),
    } as unknown as GroupRoomRpc;

    // Read-only ClientChannel requests must NEVER mark the room
    await handleGroupRoomRequest(
      { id: "c1", method: GROUPS_GET_METHOD, params: { roomId } },
      fakeGroups,
      "client",
    );
    await handleGroupRoomRequest(
      { id: "c2", method: GROUPS_READ_MESSAGES_METHOD, params: { roomId } },
      fakeGroups,
      "client",
    );
    expect(isGroupClientChannelRoom(fakeGroups, roomId)).toBe(false);

    // Desktop create/post must NEVER mark the room
    await handleGroupRoomRequest(
      { id: "d1", method: GROUPS_POST_MESSAGE_METHOD, params: { roomId, content: "hi" } },
      fakeGroups,
      "desktop",
    );
    expect(isGroupClientChannelRoom(fakeGroups, roomId)).toBe(false);

    // ClientChannel post and create DO mark the room
    await handleGroupRoomRequest(
      { id: "c3", method: GROUPS_POST_MESSAGE_METHOD, params: { roomId, content: "hi" } },
      fakeGroups,
      "client",
    );
    expect(isGroupClientChannelRoom(fakeGroups, roomId)).toBe(true);

    const createReply = await handleGroupRoomRequest(
      {
        id: "c4",
        method: GROUPS_CREATE_METHOD,
        params: {
          title: "QA",
          members: [],
        },
      },
      fakeGroups,
      "client",
    );
    expect("result" in createReply).toBe(true);
    expect(isGroupClientChannelRoom(fakeGroups, createdRoomId)).toBe(true);

    // Mixed-origin room: a subsequent official Desktop post overrides the earlier ClientChannel mark
    await handleGroupRoomRequest(
      {
        id: "d2",
        method: GROUPS_POST_MESSAGE_METHOD,
        params: { roomId: createdRoomId, content: "from desktop" },
      },
      fakeGroups,
      "desktop",
    );
    expect(isGroupClientChannelRoom(fakeGroups, createdRoomId)).toBe(false);

    // Fail-closed: delegation parent lookup error skips injection for both external turns and group wakes
    const threadId = hostThreadIdSchema.parse("ext-fail-closed-1");
    const externalFailClosed = await prepareExternalTurnInjection({
      stored: { turnMappings: [], injectedTurnPrefixes: [] } as never,
      text: "Inspect page",
      hideInput: false,
      origin: "client",
      threadId,
      threadTurnsLength: 0,
      hasDelegationParent: async () => {
        throw new Error("store unavailable");
      },
      environment: { CODEXHOST_DATA_DIR: "/tmp/ch-fail-closed" },
    });
    expect(externalFailClosed.text).toBe("Inspect page");
    expect(externalFailClosed.prefix).toBeUndefined();

    const groupFailClosed = await resolveGroupMemberSidebarBrowserPrompt(
      fakeGroups,
      roomId,
      { threadId },
      {
        store: {
          getDelegationByChild: async () => {
            throw new Error("store unavailable");
          },
        },
        dataDir: "/tmp/ch-fail-closed",
      },
    );
    expect(groupFailClosed).toBeUndefined();
  });

  it("strips recorded injected prefixes via exact SHA-256 fallback when a steered first Turn splits across native Turns", async () => {
    const threadId = hostThreadIdSchema.parse("ext-steered-split-1");
    const anchoredTurnId = hostTurnIdSchema.parse("host-turn-anchored");
    const unmappedTurn0Id = hostTurnIdSchema.parse("host-turn-0-synthetic");
    const injected = await prepareExternalTurnInjection({
      stored: { turnMappings: [], injectedTurnPrefixes: [] } as never,
      text: "Check the login page",
      hideInput: false,
      origin: "client",
      threadId,
      threadTurnsLength: 0,
      hasDelegationParent: async () => false,
      environment: { CODEXHOST_DATA_DIR: "/tmp/ch-steered-split" },
    });
    expect(injected.prefix).toBeDefined();
    const recordedPrefixes = [{ hostTurnId: anchoredTurnId, ...injected.prefix! }];

    // Exact hostTurnId match still strips normally.
    expect(
      withoutMatchingInjectedText(
        [{ type: "text", text: injected.text }],
        anchoredTurnId,
        recordedPrefixes,
      ),
    ).toEqual([{ type: "text", text: "Check the login page" }]);

    // When native history splits a steered first Turn, hostTurnId moves to turn-1 while the
    // injected prefix remains on turn-0 with a different synthetic hostTurnId.
    expect(
      withoutMatchingInjectedText(
        [{ type: "text", text: injected.text }],
        unmappedTurn0Id,
        recordedPrefixes,
      ),
    ).toEqual([{ type: "text", text: "Check the login page" }]);

    // Unrelated Turns without a matching SHA-256 prefix stay untouched.
    const untouched = [{ type: "text" as const, text: "Follow-up message without injected block" }];
    expect(withoutMatchingInjectedText(untouched, unmappedTurn0Id, recordedPrefixes)).toBe(
      untouched,
    );

    // End-to-end projection through projectExternalTurn strips turn-0's injected block cleanly.
    const projected = await projectExternalTurn(
      {
        hostThreadId: threadId,
        harnessId: harnessIdSchema.parse("antigravity"),
        cwd: "/tmp/ch-steered-split",
        injectedTurnPrefixes: recordedPrefixes,
      } as never,
      unmappedTurn0Id,
      {
        nativeTurnRef: { kind: "index", value: "0" },
        input: [{ type: "text", text: injected.text }],
        items: [],
        outcome: { status: "succeeded" },
      },
      async () => null,
    );
    const items = projected.items as Array<{
      type?: string;
      content?: Array<{ type?: string; text?: string }>;
    }>;
    const userMessage = items.find((item) => item.type === "userMessage");
    expect(userMessage?.content).toMatchObject([{ type: "text", text: "Check the login page" }]);
  });

  it("never reuses hideInput records across Turns when stripping matching user text", () => {
    const resumeTurnId = hostTurnIdSchema.parse("host-turn-resume");
    const ordinaryTurnId = hostTurnIdSchema.parse("host-turn-ordinary");
    const resumeText = "[CodexHost Resume] Continue the remaining work.";
    const hidden = withInjectedText(null, resumeText, true);
    expect(hidden.prefix?.hideInput).toBe(true);

    const recorded = [{ hostTurnId: resumeTurnId, ...hidden.prefix! }];
    // Owning resume Turn is still hidden on exact hostTurnId match.
    expect(
      withoutMatchingInjectedText([{ type: "text", text: resumeText }], resumeTurnId, recorded),
    ).toEqual([]);
    // Subsequent ordinary Turns with identical or prefixed text stay intact.
    const sameText = [{ type: "text" as const, text: resumeText }];
    expect(withoutMatchingInjectedText(sameText, ordinaryTurnId, recorded)).toBe(sameText);
    const prefixedText = [{ type: "text" as const, text: `${resumeText} Also check tests.` }];
    expect(withoutMatchingInjectedText(prefixedText, ordinaryTurnId, recorded)).toBe(prefixedText);

    // Legacy persisted hideInput records (without hideInput: true) also cannot wipe or truncate another Turn.
    const legacy = [{ ...recorded[0]!, hideInput: undefined }];
    expect(withoutMatchingInjectedText(sameText, ordinaryTurnId, legacy)).toBe(sameText);
    expect(withoutMatchingInjectedText(prefixedText, ordinaryTurnId, legacy)).toBe(prefixedText);
  });
});
