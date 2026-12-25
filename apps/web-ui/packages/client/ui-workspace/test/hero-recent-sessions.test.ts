import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  SessionListState,
  SessionSummary,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceView } from "@deepseek-ai/dsh-api-workspace-controller/client";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import type { WorkspaceId } from "@deepseek-ai/dsh-workspace/types";
import { selectHeroRecentSessions } from "../src/client/hero-recent-sessions.ts";

function summary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  const sessionId = SessionId(id);
  return {
    id: sessionId,
    title: `Session ${id}`,
    displayTitle: `Session ${id}`,
    updatedAt: 1_000,
    blank: false,
    running: false,
    agentAvailable: true,
    retainedBy: {},
    ...overrides,
  };
}

function makeList(entries: SessionSummary[]): SessionListState {
  return {
    phase: "ready",
    ids: entries.map((entry) => entry.id),
    workspaceOnlyIds: [],
    byId: Object.fromEntries(entries.map((entry) => [entry.id, entry])),
    projectionsBySession: {},
  };
}

function workspace(id: string, title: string, sessionIds: string[]): WorkspaceView {
  return {
    workspaceId: id as WorkspaceId,
    title,
    path: `/tmp/${title}`,
    createdAt: "2026-01-01T00:00:00.000Z",
    sessionIds: sessionIds.map((s) => SessionId(s)),
  };
}

describe("selectHeroRecentSessions", () => {
  it("returns empty when there are no eligible historical sessions", () => {
    const list = makeList([
      summary("blank-1", { blank: true, updatedAt: 5_000 }),
      summary("sub-1", { origin: "subagent", updatedAt: 4_000 }),
      summary("arch-1", { updatedAt: 3_000 }),
    ]);
    assert.deepEqual(
      selectHeroRecentSessions(list, [], [SessionId("arch-1")], "Default Workspace"),
      [],
    );
  });

  it("caps at 3, orders newest first, excludes child threads, and resolves project names", () => {
    const list = makeList([
      summary("s1", { title: "Older task", updatedAt: 1_000, cwd: "/tmp/fallback-repo" }),
      summary("s2", { title: "Newest task", updatedAt: 4_000, cwd: "/tmp/web-app" }),
      summary("s3", { title: "Second task", updatedAt: 3_000, cwd: "/tmp/cli-tools" }),
      summary("s4", { title: "Third task", updatedAt: 2_000, cwd: "/tmp/other-repo" }),
      summary("child-1", {
        title: "Delegated child",
        updatedAt: 9_000,
        projectionValues: { threadTreeParent: "s2" },
      }),
    ]);
    const workspaces = [
      workspace("ws-1", "Web App", ["s2"]),
      workspace("ws-2", "CLI Tools", ["s3"]),
    ];

    const result = selectHeroRecentSessions(list, workspaces, [], "Default Workspace");
    assert.deepEqual(
      result.map((item) => ({ id: item.id, title: item.title, projectName: item.projectName })),
      [
        { id: SessionId("s2"), title: "Newest task", projectName: "Web App" },
        { id: SessionId("s3"), title: "Second task", projectName: "CLI Tools" },
        { id: SessionId("s4"), title: "Third task", projectName: "other-repo" },
      ],
    );
  });
});
