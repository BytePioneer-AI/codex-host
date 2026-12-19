import { describe, expect, it } from "vitest";
import type { GroupRoom } from "@codexhost/shared-contracts";
import type { SessionId, SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import {
  collectDissolveArchiveCandidates,
  formatDissolveArchiveNotice,
} from "../src/client/groups/GroupOverlays.tsx";
import { en as groupEn } from "../src/client/groups/locales.ts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";

function makeRoom(
  roomId: string,
  members: Array<
    Partial<GroupRoom["members"][number]> & {
      memberId: string;
      threadId: string;
      displayName: string;
    }
  >,
  extra?: Partial<GroupRoom>,
): GroupRoom {
  return {
    roomId,
    title: `Room ${roomId}`,
    defaultCwd: "/work",
    unmentionedPolicy: "none",
    allowAgentMentions: true,
    maxAgentHops: 4,
    relayPaused: false,
    rosterVersion: 1,
    memory: "",
    memoryVersion: 0,
    createdAt: "2026-12-18T00:00:00.000Z",
    updatedAt: "2026-12-18T00:00:00.000Z",
    ...extra,
    members: members.map((m) => ({
      handle: m.memberId,
      harnessId: "codex",
      status: "active",
      joinedAtSeq: 1,
      lastDeliveredSeq: 1,
      lastRosterVersion: 1,
      lastMemoryVersion: 0,
      createdAt: "2026-12-18T00:00:00.000Z",
      ...m,
    })),
  } as unknown as GroupRoom;
}

describe("collectDissolveArchiveCandidates", () => {
  it("defaults only current room-created idle known-status threads to selected, leaves former/pre-existing/running/shared/unknown threads unselected, and excludes archived & remote threads", () => {
    const targetRoom = makeRoom("r1", [
      { memberId: "m1", threadId: "t-created", displayName: "Alpha", threadCreatedByRoom: true },
      {
        memberId: "m2",
        threadId: "t-existing",
        formerThreadIds: ["t-existing-old"],
        displayName: "Beta",
        threadCreatedByRoom: false,
      },
      { memberId: "m3", threadId: "t-running", displayName: "Gamma", threadCreatedByRoom: true },
      { memberId: "m4", threadId: "t-shared", displayName: "Delta", threadCreatedByRoom: true },
      { memberId: "m5", threadId: "t-archived", displayName: "Eps", threadCreatedByRoom: true },
      {
        memberId: "m6",
        threadId: "t-remote",
        displayName: "Zeta",
        hostId: "peer-1",
        threadCreatedByRoom: true,
      },
      {
        memberId: "m7",
        threadId: "t-reset-new",
        formerThreadIds: ["t-reset-old", "t-archived"],
        displayName: "Eta",
        threadCreatedByRoom: true,
      },
      {
        memberId: "m8",
        threadId: "t-unknown-summary",
        displayName: "Theta",
        threadCreatedByRoom: true,
      },
    ]);
    const otherRoom = makeRoom("r2", [
      { memberId: "o1", threadId: "t-shared", displayName: "Delta" },
    ]);
    const sessionsById = {
      "t-created": { displayTitle: "Alpha task", running: false },
      "t-existing": { displayTitle: "Main thread", running: false },
      "t-existing-old": { displayTitle: "Old thread", running: false },
      "t-running": { displayTitle: "Busy task", running: true },
      "t-shared": { displayTitle: "Shared thread", running: false },
      "t-reset-new": { displayTitle: "Eta v2", running: false },
      "t-reset-old": { displayTitle: "Eta v1", running: false },
    } as unknown as SessionListState["byId"];

    const res = collectDissolveArchiveCandidates(
      targetRoom,
      [targetRoom, otherRoom],
      ["t-archived" as SessionId],
      sessionsById,
    );

    expect(res.remoteExcludedCount).toBe(1);
    expect(
      res.candidates.map((c) => [
        c.threadId,
        c.defaultSelected,
        c.createdByRoom,
        c.isFormer,
        c.statusKnown,
        c.running,
        c.sharedWithOtherRoom,
      ]),
    ).toEqual([
      ["t-created", true, true, false, true, false, false],
      ["t-existing", false, false, false, true, false, false],
      ["t-existing-old", false, false, true, true, false, false],
      ["t-running", false, true, false, true, true, false],
      ["t-shared", false, true, false, true, false, true],
      ["t-reset-new", true, true, false, true, false, false],
      ["t-reset-old", false, false, true, true, false, false],
      ["t-unknown-summary", false, true, false, false, false, false],
    ]);
  });

  it("excludes all members of a remote-owned group room even without per-member hostId/remote fields", () => {
    const remoteRoom = makeRoom(
      "r-remote",
      [
        {
          memberId: "rm1",
          threadId: "web-remote:peer-2:t-1",
          displayName: "Remote Local Member",
          threadCreatedByRoom: true,
        },
        {
          memberId: "rm2",
          threadId: "web-remote:peer-2:t-2",
          displayName: "Removed Remote Member",
          status: "removed",
          threadCreatedByRoom: true,
        },
      ],
      {
        remote: {
          hostId: "peer-2",
          displayName: "Remote Peer",
          state: "connected",
        } as GroupRoom["remote"],
      },
    );

    const res = collectDissolveArchiveCandidates(remoteRoom, [remoteRoom], [], {});
    expect(res.candidates).toEqual([]);
    expect(res.remoteExcludedCount).toBe(1);
  });
});

describe("formatDissolveArchiveNotice", () => {
  const t = ((key: keyof typeof groupEn, params?: Record<string, string | number>) => {
    let text = groupEn[key];
    if (params !== undefined) {
      for (const [k, v] of Object.entries(params)) {
        text = text.replace(`{${k}}`, String(v));
      }
    }
    return text;
  }) as unknown as TranslateNS<"codexhostGroups">;

  it("distinguishes archived vs deleted empty sessions and lists failed session identities", () => {
    expect(
      formatDissolveArchiveNotice({ archivedCount: 2, deletedCount: 0, failedNames: [] }, t),
    ).toBe("Dissolved group and archived 2 member conversation(s).");
    expect(
      formatDissolveArchiveNotice({ archivedCount: 0, deletedCount: 1, failedNames: [] }, t),
    ).toContain("removed 1 empty member conversation(s)");
    expect(
      formatDissolveArchiveNotice({ archivedCount: 1, deletedCount: 1, failedNames: [] }, t),
    ).toBe("Dissolved group: archived 1, removed 1 empty conversation(s).");
    expect(
      formatDissolveArchiveNotice(
        { archivedCount: 1, deletedCount: 0, failedNames: ["Beta (Main thread)"] },
        t,
      ),
    ).toBe("Dissolved group: archived 1, failed 1 (Beta (Main thread)).");
    expect(
      formatDissolveArchiveNotice(
        { archivedCount: 1, deletedCount: 1, failedNames: ["Beta", "Gamma"] },
        t,
      ),
    ).toBe("Dissolved group: archived 1, removed 1 empty, failed 2 (Beta, Gamma).");
    expect(
      formatDissolveArchiveNotice({ archivedCount: 0, deletedCount: 0, failedNames: [] }, t),
    ).toBeNull();
  });
});
