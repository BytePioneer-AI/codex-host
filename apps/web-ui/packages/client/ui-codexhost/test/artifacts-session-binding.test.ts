import { describe, expect, it } from "vitest";
import type {
  SessionListState,
  SessionSummary,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { ArtifactSummary } from "@codexhost/shared-contracts/artifacts";
import type { ActiveArtifactTarget } from "../src/client/artifacts/artifacts-store.ts";
import {
  buildSessionArtifactsListParams,
  encodeRemoteArtifactSessionId,
  filterArtifactsByQuery,
  groupArtifactsForLibrary,
  matchesSessionId,
  parseArtifactSessionIdentity,
  projectShortName,
  resolveLibraryProjects,
  resolveOriginSession,
  resolveSidebarTabTarget,
  shouldAutoOpenNewArtifact,
} from "../src/client/artifacts/session-binding.ts";

function makeArtifact(
  overrides: Partial<ArtifactSummary> & { readonly id: string },
): ArtifactSummary {
  return {
    id: overrides.id,
    kind: overrides.kind ?? "document",
    title: overrides.title ?? "Architecture Spec",
    excerpt: overrides.excerpt ?? "Summary excerpt",
    entryPath: overrides.entryPath ?? "document.md",
    projectPath: overrides.projectPath === undefined ? "/workspace/alpha" : overrides.projectPath,
    originThreadId: overrides.originThreadId === undefined ? "thr_1" : overrides.originThreadId,
    originRoomId: overrides.originRoomId ?? null,
    sourceUiCardId: overrides.sourceUiCardId ?? null,
    workspaceSyncPath: overrides.workspaceSyncPath ?? null,
    headVersion: overrides.headVersion ?? 1,
    fileCount: overrides.fileCount ?? 1,
    totalBytes: overrides.totalBytes ?? 256,
    createdAt: overrides.createdAt ?? "2026-12-27T00:00:00.000Z",
    updatedAt: overrides.updatedAt ?? "2026-12-27T01:00:00.000Z",
    deletedAt: overrides.deletedAt ?? null,
  };
}

function makeSessionSummary(id: string, title: string, cwd?: string): SessionSummary {
  return {
    id: id as SessionId,
    title,
    displayTitle: title,
    cwd,
    updatedAt: 1_700_000_000_000,
    blank: false,
  } as unknown as SessionSummary;
}

const LABELS = {
  deletedSession: "Deleted chat",
  unlinkedSession: "Unlinked chat",
  unlinkedProject: "No project",
  untitledSession: "Untitled chat",
};

describe("resolveSidebarTabTarget & auto-open isolation", () => {
  const activeOther: ActiveArtifactTarget = {
    artifactId: "art_01OTHER0000000000000000001",
    version: 4,
    anchor: "other-anchor",
    mode: "compare",
    compareFromVersion: 3,
    requestSeq: 9,
  };

  it("never falls back to global active artifact when tab params have no artifactId", () => {
    expect(resolveSidebarTabTarget(undefined, activeOther, 1)).toBeNull();
    expect(resolveSidebarTabTarget({}, activeOther, 2)).toBeNull();
  });

  it("isolates tab params from another session's active artifact without leaking fields or requestSeq", () => {
    const resolved = resolveSidebarTabTarget(
      {
        artifactId: "art_01LOCAL0000000000000000001",
        version: 2,
        anchor: "intro",
        mode: "read",
        requestSeq: 4,
      },
      activeOther,
      1,
    );

    expect(resolved).toEqual({
      artifactId: "art_01LOCAL0000000000000000001",
      version: 2,
      anchor: "intro",
      mode: "read",
      requestSeq: 4,
    });
  });

  it("syncs requestSeq only when active matches the same artifactId and hostId", () => {
    const sameArtifactActive: ActiveArtifactTarget = {
      artifactId: "art_01LOCAL0000000000000000001",
      hostId: "peer-1",
      requestSeq: 12,
    };

    const sameHost = resolveSidebarTabTarget(
      { artifactId: "art_01LOCAL0000000000000000001", hostId: "peer-1", requestSeq: 5 },
      sameArtifactActive,
      2,
    );
    expect(sameHost?.requestSeq).toBe(12);

    const diffHost = resolveSidebarTabTarget(
      { artifactId: "art_01LOCAL0000000000000000001", hostId: "peer-2", requestSeq: 5 },
      sameArtifactActive,
      2,
    );
    expect(diffHost?.requestSeq).toBe(5);
  });

  it("evaluates auto-open eligibility against detail.artifact.headVersion and deletedAt", () => {
    expect(
      shouldAutoOpenNewArtifact({
        artifact: { headVersion: 1, deletedAt: null },
      }),
    ).toBe(true);
    expect(
      shouldAutoOpenNewArtifact({
        artifact: { headVersion: 2, deletedAt: null },
      }),
    ).toBe(false);
    expect(
      shouldAutoOpenNewArtifact({
        artifact: { headVersion: 1, deletedAt: "2026-12-27T02:00:00.000Z" },
      }),
    ).toBe(false);
  });
});

describe("session identity parsing, scoping, and query filtering", () => {
  it("parses local, remote, and remote-draft session IDs and matches sessions accurately", () => {
    const remoteId = encodeRemoteArtifactSessionId("peer-a", "thr_remote_7");
    expect(parseArtifactSessionIdentity(remoteId)).toEqual({
      hostId: "peer-a",
      originThreadId: "thr_remote_7",
      isRemoteDraft: false,
    });
    expect(parseArtifactSessionIdentity("web-remote:draft-123")).toEqual({
      originThreadId: "web-remote:draft-123",
      isRemoteDraft: true,
    });
    expect(parseArtifactSessionIdentity("thr_local_1")).toEqual({
      originThreadId: "thr_local_1",
      isRemoteDraft: false,
    });

    expect(matchesSessionId("thr_local_1", "thr_local_1")).toBe(true);
    expect(matchesSessionId(remoteId, "thr_remote_7", "peer-a")).toBe(true);
    expect(matchesSessionId(remoteId, "thr_remote_7", "peer-b")).toBe(false);
    expect(matchesSessionId("peer-a:thr_remote_7", "thr_remote_7", "peer-a")).toBe(true);
    expect(matchesSessionId("thr_local_1", "thr_local_2")).toBe(false);
  });

  it("builds listArtifacts parameters for session, project, and all scopes", () => {
    const remoteId = encodeRemoteArtifactSessionId("peer-a", "thr_remote_7");

    expect(buildSessionArtifactsListParams("session", { sessionId: "thr_local_1" })).toEqual({
      originThreadId: "thr_local_1",
      limit: 100,
    });
    expect(buildSessionArtifactsListParams("session", { sessionId: remoteId })).toEqual({
      originThreadId: "thr_remote_7",
      hostId: "peer-a",
      limit: 100,
    });
    expect(
      buildSessionArtifactsListParams("session", { sessionId: "web-remote:draft-1" }),
    ).toBeNull();
    expect(buildSessionArtifactsListParams("project", { sessionId: "thr_local_1" })).toBeNull();
    expect(
      buildSessionArtifactsListParams("project", {
        sessionId: remoteId,
        projectPath: "/srv/app",
      }),
    ).toEqual({
      projectPath: "/srv/app",
      hostId: "peer-a",
      limit: 100,
    });
    expect(buildSessionArtifactsListParams("all", { sessionId: "thr_local_1" })).toEqual({
      limit: 100,
    });
  });

  it("filters artifacts by title, excerpt, entryPath, or kind", () => {
    const items = [
      makeArtifact({
        id: "art_1",
        title: "Release Notes",
        kind: "document",
        entryPath: "notes.md",
      }),
      makeArtifact({
        id: "art_2",
        title: "System Graph",
        excerpt: "Payment flow",
        kind: "diagram",
        entryPath: "flow.mmd",
      }),
      makeArtifact({ id: "art_3", title: "Pricing Tool", kind: "web", entryPath: "index.html" }),
    ];

    expect(filterArtifactsByQuery(items, "")).toHaveLength(3);
    expect(filterArtifactsByQuery(items, "payment").map((x) => x.id)).toEqual(["art_2"]);
    expect(filterArtifactsByQuery(items, "index.html").map((x) => x.id)).toEqual(["art_3"]);
    expect(filterArtifactsByQuery(items, "WEB").map((x) => x.id)).toEqual(["art_3"]);
  });
});

describe("origin session resolution & library grouping", () => {
  const remoteSessionKey = encodeRemoteArtifactSessionId("peer-x", "thr_remote_9");
  const sessionsById: SessionListState["byId"] = {
    ["thr_alive" as SessionId]: makeSessionSummary(
      "thr_alive",
      "Billing Refactor",
      "/repo/billing",
    ),
    ["thr_untitled" as SessionId]: makeSessionSummary("thr_untitled", "   ", "/repo/misc"),
    [remoteSessionKey as SessionId]: makeSessionSummary(
      remoteSessionKey,
      "Remote Investigation",
      "/remote/proj",
    ),
  };

  it("resolves alive, remote, deleted, and unlinked origin sessions", () => {
    expect(resolveOriginSession("thr_alive", sessionsById)).toEqual({
      status: "alive",
      sessionId: "thr_alive",
      title: "Billing Refactor",
      projectPath: "/repo/billing",
    });
    expect(resolveOriginSession("thr_remote_9", sessionsById, "peer-x")).toEqual({
      status: "alive",
      sessionId: remoteSessionKey,
      title: "Remote Investigation",
      projectPath: "/remote/proj",
    });
    expect(resolveOriginSession("thr_gone", sessionsById)).toEqual({
      status: "deleted",
      originThreadId: "thr_gone",
    });
    expect(resolveOriginSession(null, sessionsById)).toEqual({ status: "unlinked" });
    expect(projectShortName("/Users/demo/code/my-app/")).toBe("my-app");
    expect(projectShortName("C:\\work\\service\\")).toBe("service");
  });

  it("resolves missing project paths without relinking detached or projectless sessions", () => {
    const items = [
      makeArtifact({ id: "old", originThreadId: "thr_alive", projectPath: null }),
      makeArtifact({ id: "remote", originThreadId: remoteSessionKey, projectPath: " " }),
      makeArtifact({ id: "saved", originThreadId: "thr_alive", projectPath: "/original" }),
      makeArtifact({ id: "deleted", originThreadId: "thr_gone", projectPath: null }),
      makeArtifact({ id: "loose", originThreadId: "scratch", projectPath: null }),
    ];
    const sessions: SessionListState["byId"] = {
      ...sessionsById,
      ["scratch" as SessionId]: {
        ...makeSessionSummary("scratch", "Notes", "/temporary/work"),
        projectionValues: {
          sessionListMetadata: { blank: false, lastPromptAt: null, projectless: true },
        },
      },
    };
    expect(resolveOriginSession("scratch", sessions)).not.toHaveProperty("projectPath");
    const { items: rows } = resolveLibraryProjects(items, sessions);
    expect(rows.map((row) => row.projectPath)).toEqual([
      "/repo/billing",
      "/remote/proj",
      "/original",
      null,
      null,
    ]);
    expect(items[0]?.projectPath).toBeNull();
    const assigned = (projectPath: string | null): SessionListState["byId"] => ({
      ...sessions,
      ["scratch" as SessionId]: {
        ...makeSessionSummary("scratch", "Notes", "/temporary/work"),
        projectionValues: {
          sessionListMetadata: { blank: false, lastPromptAt: null, projectPath },
        },
      },
    });
    expect(resolveLibraryProjects(items, assigned("/atlas")).items.at(-1)?.projectPath).toBe(
      "/atlas",
    );
    expect(resolveLibraryProjects(items, assigned(null)).items.at(-1)?.projectPath).toBeNull();
  });

  it("requests only unseen origins for legacy artifacts and groups them once the summary arrives", () => {
    const items = [
      makeArtifact({ id: "old", originThreadId: "history", projectPath: null }),
      makeArtifact({ id: "diagram", originThreadId: "history", projectPath: " " }),
      makeArtifact({ id: "saved", originThreadId: "other", projectPath: "/original" }),
      makeArtifact({ id: "detached", originThreadId: null, projectPath: null }),
      makeArtifact({ id: "scratch", originThreadId: "scratch", projectPath: null }),
    ];
    const known: SessionListState["byId"] = {
      ["scratch" as SessionId]: {
        ...makeSessionSummary("scratch", "Notes", "/temporary/work"),
        projectionValues: {
          sessionListMetadata: { blank: false, lastPromptAt: null, projectless: true },
        },
      },
    };
    expect(resolveLibraryProjects(items, known).missingOriginIds).toEqual(["history"]);
    const loaded = {
      ...known,
      ["history" as SessionId]: {
        ...makeSessionSummary("history", "Previous designs", "/worktree"),
        projectionValues: {
          sessionListMetadata: { blank: false, lastPromptAt: null, projectPath: "/atlas" },
        },
      },
    };
    const resolved = resolveLibraryProjects(items, loaded);
    expect(resolved.missingOriginIds).toEqual([]);
    expect(
      groupArtifactsForLibrary(resolved.items, "project", { labels: LABELS }).map(
        ({ title, count }) => [title, count],
      ),
    ).toEqual([
      ["atlas", 2],
      ["original", 1],
      ["No project", 2],
    ]);
    expect(items[0]?.projectPath).toBeNull();
  });

  it("groups artifacts by session, project, and flat modes with deleted & unlinked handling", () => {
    const items = [
      makeArtifact({
        id: "art_1",
        title: "A1",
        originThreadId: "thr_alive",
        projectPath: "/repo/billing/",
      }),
      makeArtifact({
        id: "art_2",
        title: "A2",
        originThreadId: "thr_gone",
        projectPath: "/repo/billing",
      }),
      makeArtifact({
        id: "art_3",
        title: "A3",
        originThreadId: "thr_alive",
        projectPath: "/repo/billing",
      }),
      makeArtifact({
        id: "art_4",
        title: "A4",
        originThreadId: null,
        projectPath: null,
      }),
      makeArtifact({
        id: "art_5",
        title: "A5",
        originThreadId: "thr_untitled",
        projectPath: "/repo/misc",
      }),
    ];

    expect(groupArtifactsForLibrary(items, "flat", { sessionsById, labels: LABELS })).toEqual([]);

    const bySession = groupArtifactsForLibrary(items, "session", { sessionsById, labels: LABELS });
    expect(
      bySession.map((g) => ({
        key: g.key,
        title: g.title,
        subtitle: g.subtitle,
        count: g.count,
        sessionId: g.sessionId,
        isDeletedSession: g.isDeletedSession,
        isUnlinked: g.isUnlinked,
        ids: g.items.map((i) => i.id),
      })),
    ).toEqual([
      {
        key: "session:thr_alive",
        title: "Billing Refactor",
        subtitle: "billing",
        count: 2,
        sessionId: "thr_alive",
        isDeletedSession: undefined,
        isUnlinked: undefined,
        ids: ["art_1", "art_3"],
      },
      {
        key: "session:thr_gone",
        title: "Deleted chat",
        subtitle: "billing",
        count: 1,
        sessionId: undefined,
        isDeletedSession: true,
        isUnlinked: undefined,
        ids: ["art_2"],
      },
      {
        key: "session:__unlinked__",
        title: "Unlinked chat",
        subtitle: undefined,
        count: 1,
        sessionId: undefined,
        isDeletedSession: undefined,
        isUnlinked: true,
        ids: ["art_4"],
      },
      {
        key: "session:thr_untitled",
        title: "Untitled chat",
        subtitle: "misc",
        count: 1,
        sessionId: "thr_untitled",
        isDeletedSession: undefined,
        isUnlinked: undefined,
        ids: ["art_5"],
      },
    ]);

    const byProject = groupArtifactsForLibrary(items, "project", { sessionsById, labels: LABELS });
    expect(
      byProject.map((g) => ({
        key: g.key,
        title: g.title,
        count: g.count,
        isUnlinked: g.isUnlinked,
        ids: g.items.map((i) => i.id),
      })),
    ).toEqual([
      {
        key: "project:/repo/billing",
        title: "billing",
        count: 3,
        isUnlinked: undefined,
        ids: ["art_1", "art_2", "art_3"],
      },
      {
        key: "project:__unlinked__",
        title: "No project",
        count: 1,
        isUnlinked: true,
        ids: ["art_4"],
      },
      {
        key: "project:/repo/misc",
        title: "misc",
        count: 1,
        isUnlinked: undefined,
        ids: ["art_5"],
      },
    ]);
  });
});
