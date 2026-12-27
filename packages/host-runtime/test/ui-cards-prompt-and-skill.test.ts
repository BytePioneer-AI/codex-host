import { randomUUID } from "node:crypto";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  groupMemberIdSchema,
  groupRoomIdSchema,
  hostThreadIdSchema,
  type GroupMessage,
  type GroupRoom,
} from "@codexhost/shared-contracts";

import {
  isDeferredPendingRecord,
  prependCompactedRoleInjectedText,
  withoutInjectedText,
} from "../src/external-thread-side-chat.js";
import { packGroupContext } from "../src/group-context-packer.js";
import { HOST_SKILLS_PROMPT_HEADER, formatHostSkillsPrompt } from "../src/host-skills-prompt.js";
import {
  appendUiCardsDeveloperInstructions,
  formatUiCardsFirstTurnPrompt,
  isManagedOfficialDeveloperInstructions,
  withFirstTurnUiCardsInjectedText,
} from "../src/ui-cards-prompt.js";
import { CODEXHOST_UI_SKILL, ensureUiCardsSkill, uiCardsSkillPath } from "../src/ui-cards-skill.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "codexhost-ui-cards-skill-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("ui-cards private Skill", () => {
  it("writes only under <codexhostDataDir>/skills/codexhost-ui/SKILL.md and never touches ~/.agents or ~/.claude", async () => {
    const dir = await makeTempDir();
    const fakeHome = path.join(dir, "home");
    const dataDir = path.join(fakeHome, ".codexhost");
    const env: NodeJS.ProcessEnv = { HOME: fakeHome, CODEXHOST_DATA_DIR: dataDir };

    const first = await ensureUiCardsSkill({ environment: env });
    expect(first.status).toBe("installed");
    expect(first.version).toBe(3);
    expect(first.path).toBe(path.join(dataDir, "skills", "codexhost-ui", "SKILL.md"));
    expect(uiCardsSkillPath({ environment: env })).toBe(first.path);

    const content = await readFile(first.path, "utf8");
    expect(content).toBe(CODEXHOST_UI_SKILL);
    expect(content).toContain("--mode spec");
    expect(content).toContain("plain Markdown table suffices");
    expect(content).toContain("@' ... '@ | & $env:CODEXHOST_CLI_PATH ui ... --file -");
    expect(content).not.toContain("~/.codexhost/");
    expect(content).toContain("window.codexhostUi.submit");
    expect(content).toContain("window.codexhostUi.dismiss");
    expect(content).toContain("window.codexhostUi.getInitialState");
    expect(content).toContain("window.codexhostUi.isReadonly");
    expect(content).toContain("pending_async");

    const second = await ensureUiCardsSkill({ environment: env });
    expect(second.status).toBe("current");

    // Global skill directories must never be created or written.
    await expect(access(path.join(fakeHome, ".agents"))).rejects.toThrow();
    await expect(access(path.join(fakeHome, ".claude"))).rejects.toThrow();
  });
});

describe("ui-cards first-turn prompts", () => {
  it("dynamically prepends <codexhost_skills> on external first turn without pre-filling pendingInjectedText and strips cleanly on replay", () => {
    const stored = {
      state: "creating" as const,
      nativeSessionRef: undefined,
      pendingInjectedText: undefined,
      releasedInjectedTexts: 0,
      turnMappings: [],
      injectedTurnPrefixes: undefined,
      subagent: undefined,
    };

    // Prewarm eligibility must remain intact because pendingInjectedText is untouched.
    expect(isDeferredPendingRecord(stored)).toBe(false);

    const userText = "Compare two header designs for me.";
    const dataDir = "/tmp/ch-data";
    const expectedSkillPath = path.join(
      path.resolve(dataDir),
      "skills",
      "codexhost-ui",
      "SKILL.md",
    );
    const injected = withFirstTurnUiCardsInjectedText(stored, userText, {
      dataDirectory: dataDir,
    });

    expect(injected.through).toBe(0);
    expect(injected.prefix).toBeDefined();
    expect(injected.text).toContain("<codexhost_skills>");
    expect(injected.text).toContain("</codexhost_skills>");
    expect(injected.text).not.toContain("<codexhost_ui>");
    expect(injected.text).not.toContain("codexhost-browser");
    expect(injected.text).toContain(HOST_SKILLS_PROMPT_HEADER);
    expect(injected.text).toContain(`- codexhost-ui (${expectedSkillPath}):`);
    expect(injected.text).not.toContain("ui --help");
    expect(injected.text).toContain(userText);
    expect(stored.pendingInjectedText).toBeUndefined();

    // Official Codex Desktop (`origin === "desktop"`) explicitly disables UI cards injection.
    const desktopSkipped = withFirstTurnUiCardsInjectedText(stored, userText, {
      dataDirectory: "/tmp/ch-data",
      injectUiCards: false,
    });
    expect(desktopSkipped.text).toBe(userText);
    expect(desktopSkipped.prefix).toBeUndefined();

    // Replay stripping via withoutInjectedText removes the injected hint 100%.
    const replayed = withoutInjectedText([{ type: "text", text: injected.text }], {
      hostTurnId: "turn-1" as never,
      ...injected.prefix!,
    });
    expect(replayed).toEqual([{ type: "text", text: userText }]);

    // Attachment context stays at offset 0 so Harnesses still detect attached images.
    const attachmentPrompt =
      "# Files mentioned by the user:\n- a.png\n\n## My request:\nReview this.";
    const withAttachment = withFirstTurnUiCardsInjectedText(stored, attachmentPrompt, {
      dataDirectory: "/tmp/ch-data",
    });
    expect(withAttachment.text.startsWith("# Files mentioned by the user:")).toBe(true);
    const strippedAttachment = withoutInjectedText([{ type: "text", text: withAttachment.text }], {
      hostTurnId: "turn-2" as never,
      ...withAttachment.prefix!,
    });
    expect(strippedAttachment).toEqual([{ type: "text", text: attachmentPrompt }]);

    // Subsequent turns do not re-inject the hint.
    const turn2 = withFirstTurnUiCardsInjectedText(
      { ...stored, turnMappings: [{ hostTurnId: "turn-1" } as never] },
      "Follow-up message",
      { dataDirectory: "/tmp/ch-data" },
    );
    expect(turn2.text).toBe("Follow-up message");
    expect(turn2.prefix).toBeUndefined();
  });

  it("merges compacted role extraPrefixes after attachment context and keeps non-zero offset replay metadata intact", () => {
    const roleEnvelope =
      '<codexhost_role slug="qa" name="QA">\nVerify carefully.\n</codexhost_role>';
    const held = {
      pendingInjectedText: ["BOUNDARY NOTE"],
      releasedInjectedTexts: 0,
      turnMappings: [],
      injectedTurnPrefixes: [],
    };
    const attachmentText =
      "# Files mentioned by the user:\n\n## a.png: /tmp/a.png\n\n## My request:\nReview this";
    const merged = withFirstTurnUiCardsInjectedText(held, attachmentText, {
      injectUiCards: false,
      extraPrefixes: [roleEnvelope],
    });
    expect(merged.prefix?.offset).toBeGreaterThan(0);
    expect(merged.text.startsWith("# Files mentioned by the user:")).toBe(true);
    expect(merged.text).toContain(`BOUNDARY NOTE\n\n${roleEnvelope}\n\nReview this`);
    expect(
      withoutInjectedText([{ type: "text", text: merged.text }], {
        hostTurnId: "turn-merged-role" as never,
        ...merged.prefix!,
      }),
    ).toEqual([{ type: "text", text: attachmentText }]);

    // prependCompactedRoleInjectedText never clobbers a non-zero offset prefix.
    expect(prependCompactedRoleInjectedText(merged, roleEnvelope)).toBe(merged);
  });

  it("validates managed official developerInstructions for <codexhost_skills>, legacy blocks, and <codexhost_role> combinations", () => {
    const uiOnly = formatUiCardsFirstTurnPrompt({ dataDirectory: "/tmp/ch-data" });
    const bothSkills = formatHostSkillsPrompt({
      uiCards: true,
      sidebarBrowser: true,
      dataDirectory: "/home/alice/.codexhost",
    })!;
    const roleOnly =
      '<codexhost_role slug="reviewer" name="Reviewer">\nReview diffs.\n</codexhost_role>';
    const combined = appendUiCardsDeveloperInstructions(roleOnly, {
      dataDirectory: "/tmp/ch-data",
    });
    const roleWithBothSkills = `${roleOnly}\n\n${bothSkills}`;

    // Current unified `<codexhost_skills>` block alone and combined with `<codexhost_role>`.
    expect(isManagedOfficialDeveloperInstructions(uiOnly)).toBe(true);
    expect(isManagedOfficialDeveloperInstructions(bothSkills)).toBe(true);
    expect(isManagedOfficialDeveloperInstructions(roleOnly)).toBe(true);
    expect(isManagedOfficialDeveloperInstructions(combined)).toBe(true);
    expect(isManagedOfficialDeveloperInstructions(roleWithBothSkills)).toBe(true);
    expect(isManagedOfficialDeveloperInstructions(`${bothSkills}\n\n${roleOnly}`)).toBe(true);
    expect(appendUiCardsDeveloperInstructions(combined, { dataDirectory: "/tmp/ch-data" })).toBe(
      combined,
    );

    // Legacy `<codexhost_ui>` and `<codexhost_browser>` blocks remain valid for old thread resume.
    const legacyUi = "<codexhost_ui>\nlegacy ui\n</codexhost_ui>";
    const legacyBrowser = "<codexhost_browser>legacy browser</codexhost_browser>";
    expect(isManagedOfficialDeveloperInstructions(legacyUi)).toBe(true);
    expect(isManagedOfficialDeveloperInstructions(legacyBrowser)).toBe(true);
    expect(isManagedOfficialDeveloperInstructions(`${legacyUi}\n\n${legacyBrowser}`)).toBe(true);
    expect(
      isManagedOfficialDeveloperInstructions(`${roleOnly}\n\n${legacyUi}\n\n${legacyBrowser}`),
    ).toBe(true);

    // Role bodies containing a literal </codexhost_role> tag remain valid when wrapped properly.
    const roleWithLiteralClose =
      '<codexhost_role slug="reviewer" name="Reviewer">\nPlease keep </codexhost_role> literal.\n</codexhost_role>';
    const combinedWithLiteralClose = appendUiCardsDeveloperInstructions(roleWithLiteralClose, {
      dataDirectory: "/tmp/ch-data",
    });
    expect(isManagedOfficialDeveloperInstructions(roleWithLiteralClose)).toBe(true);
    expect(isManagedOfficialDeveloperInstructions(combinedWithLiteralClose)).toBe(true);
    expect(isManagedOfficialDeveloperInstructions(`${roleWithLiteralClose}\n\n${bothSkills}`)).toBe(
      true,
    );
    expect(
      isManagedOfficialDeveloperInstructions(
        `${roleWithLiteralClose}\n\n${legacyUi}\n\n${legacyBrowser}`,
      ),
    ).toBe(true);
    expect(isManagedOfficialDeveloperInstructions(`${roleWithLiteralClose}\nextra text`)).toBe(
      false,
    );

    // Unmanaged text outside managed tags or unclosed blocks must still be rejected.
    expect(isManagedOfficialDeveloperInstructions("Arbitrary user prompt")).toBe(false);
    expect(isManagedOfficialDeveloperInstructions(`${uiOnly}\nextra text`)).toBe(false);
    expect(isManagedOfficialDeveloperInstructions("<codexhost_skills>unclosed")).toBe(false);
    expect(isManagedOfficialDeveloperInstructions("<codexhost_ui>unclosed")).toBe(false);
    expect(isManagedOfficialDeveloperInstructions("<codexhost_browser>unclosed")).toBe(false);
  });

  it("injects the compact silent-read UI cards rule in group-context-packer only on first wake (includeRules=true)", () => {
    const roomId = groupRoomIdSchema.parse(randomUUID());
    const memberId = groupMemberIdSchema.parse(randomUUID());
    const threadId = hostThreadIdSchema.parse("t1");
    const now = "2026-12-25T00:00:00.000Z";
    const room: GroupRoom = {
      version: 1,
      roomId,
      title: "Design Room",
      defaultCwd: "/tmp",
      unmentionedPolicy: "none",
      allowAgentMentions: true,
      relayPaused: false,
      humanEpoch: 1,
      lastSeq: 2,
      rosterVersion: 1,
      memoryVersion: 0,
      createdAt: now,
      updatedAt: now,
      members: [
        {
          memberId,
          handle: "designer",
          displayName: "Designer",
          harnessId: "codex",
          threadId,
          status: "active",
          joinedAtSeq: 0,
          lastDeliveredSeq: 0,
          lastRosterVersion: 0,
        },
      ],
    };
    const messages: GroupMessage[] = [
      {
        roomId,
        seq: 1,
        messageId: "msg-1",
        senderType: "user",
        senderName: "User",
        content: "@designer please compare layouts",
        mentionedMemberIds: [memberId],
        hopCount: 0,
        createdAt: now,
      },
    ];

    const firstWake = packGroupContext(room, room.members[0]!, messages);
    expect(firstWake).toContain("UI cards: read ");
    expect(firstWake).toContain("silently (without announcing it)");
    expect(firstWake).toContain(path.join("skills", "codexhost-ui", "SKILL.md"));
    expect(firstWake).not.toContain("~/.codexhost");
    expect(firstWake).not.toContain("ui --help");

    const secondWake = packGroupContext(
      room,
      { ...room.members[0]!, lastDeliveredSeq: 1, lastRosterVersion: 1 },
      [
        {
          ...messages[0]!,
          seq: 2,
          messageId: "msg-2",
          content: "Follow up",
        },
      ],
    );
    expect(secondWake).not.toContain("UI cards:");
  });
});
