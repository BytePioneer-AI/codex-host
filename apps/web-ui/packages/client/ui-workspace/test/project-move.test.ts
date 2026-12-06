import { describe, expect, it } from "vitest";
import type {
  WorkspaceId,
  WorkspaceThreadSection,
  WorkspaceView,
} from "@deepseek-ai/dsh-api-workspace-controller/types";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  createProjectMoveCoordinator,
  projectMoveTargets,
  sessionHasThreadTreeParent,
  type ProjectMoveSteps,
} from "../src/client/session-actions/project-move.ts";

const sid = (value: string): SessionId => value as SessionId;
const wid = (value: string): WorkspaceId => value as WorkspaceId;
const project = (id: string, sessionIds: string[]): WorkspaceView =>
  ({
    workspaceId: wid(`codex-project:${id}`),
    projectId: id,
    title: id,
    sessionIds: sessionIds.map(sid),
  }) as unknown as WorkspaceView;
const section = (id: string, threadIds: string[]): WorkspaceThreadSection => ({
  id,
  name: id,
  threadIds: threadIds.map(sid),
});

function steps(overrides: Partial<ProjectMoveSteps> = {}) {
  const writes: string[] = [];
  const base: ProjectMoveSteps = {
    placement: () => ({
      items: [project("a", ["t"]), project("b", [])],
      threadSections: [section("s", ["t"])],
      archivedSessionIds: [],
    }),
    assign: async (sessionId, workspaceId) => {
      writes.push(`assign ${sessionId} ${workspaceId}`);
    },
    leaveSection: async (sessionId, sectionId) => {
      writes.push(`leave ${sessionId} ${sectionId}`);
    },
  };
  return { writes, steps: { ...base, ...overrides } };
}

const expectEqual = (actual: unknown, expected: unknown) => expect(actual).toEqual(expected);

describe("project move", () => {
  it("lists a sectioned Thread's own project as a target, since the section hides it there", () => {
    const items = [project("a", ["t"]), project("b", [])];
    expectEqual([...projectMoveTargets({ items }, sid("t"))], [wid("codex-project:b")]);
    expectEqual(
      [...projectMoveTargets({ items, threadSections: [section("s", ["t"])] }, sid("t"))],
      [wid("codex-project:a"), wid("codex-project:b")],
    );
  });

  it("assigns the project, then takes the Thread out of its section", async () => {
    const { writes, steps: s } = steps();
    expectEqual(
      await createProjectMoveCoordinator(s).move(sid("t"), wid("codex-project:b")),
      "moved",
    );
    expectEqual(writes, ["assign t codex-project:b", "leave t s"]);
  });

  it("reports a project write that left the Thread in its section", async () => {
    const { writes, steps: s } = steps({
      leaveSection: async () => {
        throw new Error("offline");
      },
    });
    await expect(
      createProjectMoveCoordinator(s).move(sid("t"), wid("codex-project:b")),
    ).rejects.toMatchObject({ stage: "section", message: "offline" });
    expectEqual(writes, ["assign t codex-project:b"]);
  });

  it("treats an unavailable section-move method as a section-stage failure after the project write", async () => {
    const { writes, steps: s } = steps({
      leaveSection: async () => {
        throw new Error("Section moves are unavailable");
      },
    });
    await expect(
      createProjectMoveCoordinator(s).move(sid("t"), wid("codex-project:b")),
    ).rejects.toMatchObject({
      stage: "section",
      message: "Section moves are unavailable",
    });
    expectEqual(writes, ["assign t codex-project:b"]);
  });

  it("uses the Host parent projection, not display-tree depth, for tree-child eligibility", () => {
    expect(sessionHasThreadTreeParent({ threadTreeParent: "missing-parent" })).toBe(true);
    expect(sessionHasThreadTreeParent({ threadTreeParent: null })).toBe(false);
    expect(sessionHasThreadTreeParent({})).toBe(false);
    expect(sessionHasThreadTreeParent(undefined)).toBe(false);
  });

  it("surfaces an unconfirmed section write instead of claiming success", async () => {
    const { steps: s } = steps({ leaveSection: async () => ({ status: "unknown" }) });
    expectEqual(
      await createProjectMoveCoordinator(s).move(sid("t"), wid("codex-project:b")),
      "sectionUnknown",
    );
  });

  it("rechecks eligibility at submit and writes nothing for an archived, delegated or busy Thread", async () => {
    const archived = steps({
      placement: () => ({ items: [project("b", [])], archivedSessionIds: [sid("t")] }),
    });
    await expect(
      createProjectMoveCoordinator(archived.steps).move(sid("t"), wid("codex-project:b")),
    ).rejects.toMatchObject({ stage: "unavailable" });
    const child = steps({ isTreeChild: () => true });
    await expect(
      createProjectMoveCoordinator(child.steps).move(sid("t"), wid("codex-project:b")),
    ).rejects.toMatchObject({ stage: "unavailable" });
    const busy = steps({ isBusy: () => true });
    expectEqual(
      await createProjectMoveCoordinator(busy.steps).move(sid("t"), wid("codex-project:b")),
      "skipped",
    );
    expectEqual([...archived.writes, ...child.writes, ...busy.writes], []);
  });

  it("skips a second move of the same Thread while the first is in flight", async () => {
    let release!: () => void;
    const { writes, steps: s } = steps({
      assign: (sessionId) => {
        writes.push(`assign ${sessionId}`);
        return new Promise<void>((resolve) => {
          release = resolve;
        });
      },
    });
    const coordinator = createProjectMoveCoordinator(s);
    const first = coordinator.move(sid("t"), wid("codex-project:b"));
    expectEqual(coordinator.isMoving(sid("t")), true);
    expectEqual(await coordinator.move(sid("t"), wid("codex-project:b")), "skipped");
    release();
    expectEqual(await first, "moved");
    expectEqual(coordinator.isMoving(sid("t")), false);
    expectEqual(writes, ["assign t", "leave t s"]);
  });
});
