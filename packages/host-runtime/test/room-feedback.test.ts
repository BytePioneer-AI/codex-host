import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { it, expect, vi, beforeEach } from "vitest";
import {
  type RoomTask,
  type RoomFeedbackSelection,
  roomFeedbackParamsSchema,
} from "@codexhost/shared-contracts";
import { groupMember, groupRoom } from "./group-chat-fixture.js";
import { RoomFeedbackService } from "../src/room-feedback.js";
import { verifyFeedbackDiff } from "../src/room-feedback-git.js";
vi.mock("../src/room-feedback-git.js", () => ({ verifyFeedbackDiff: vi.fn() }));
beforeEach(() => {
  vi.mocked(verifyFeedbackDiff).mockReset().mockResolvedValue("verified line");
});
const root = resolve("fixture");
function fixture() {
  const owner = groupMember("owner", { cwd: root });
  const room = groupRoom([owner], { defaultCwd: root });
  const task: RoomTask = {
    id: randomUUID(),
    ownerId: owner.memberId,
    ownerThreadId: owner.threadId,
    sourceSeq: 1,
    status: "review",
    attempts: [],
    dependsOn: [],
    paths: ["src/"],
    deliverable: "Fix sidebar",
    check: "Test",
  };
  const board = { roomId: room.roomId, tasks: [task], revision: 1, readOnly: false };
  const selection: RoomFeedbackSelection = {
    repoRoot: root,
    headSha: "b".repeat(40),
    branch: "main",
    scope: "unstaged",
    path: "src/a.ts",
    lineStart: 1,
    lineEnd: 1,
    side: "new",
    patch: "diff",
    note: "Check this",
  };
  // A second room on the same repository, initially without claims.
  const peer = groupMember("peer", { cwd: root });
  const otherRoom = groupRoom([peer], { defaultCwd: root });
  const otherBoard = {
    roomId: otherRoom.roomId,
    tasks: [] as RoomTask[],
    revision: 0,
    readOnly: false,
  };
  let exclusive = false;
  const send = vi.fn(async () => {
    // The real section is the task claims lock + the Group Room roster fence; send happens inside.
    expect(exclusive).toBe(true);
    return {
      status: "running" as const,
      turnId: "turn",
      threadId: owner.threadId,
      harnessId: owner.harnessId,
      next: { read: "read", wait: "wait" },
    };
  });
  const thread = {
    status: "completed" as const,
    threadId: owner.threadId,
    harnessId: owner.harnessId,
    cwd: root,
    progress: [],
    turn: null,
    result: { availability: "available" as const, text: "PRIVATE" },
  };
  const opts = {
    rooms: async (): Promise<(typeof room)[]> => [room, otherRoom],
    board: async (roomId: string) => (roomId === otherRoom.roomId ? otherBoard : board),
    exclusive: async <T>(work: () => Promise<T>) => {
      exclusive = true;
      try {
        return await work();
      } finally {
        exclusive = false;
      }
    },
    api: { read: async () => thread, send },
  };
  const service = new RoomFeedbackService(opts);
  const preview = () => service.execute({ action: "preview", selection });
  const prepare = async () => {
    const p = await preview();
    if (p.status !== "preview") throw Error(p.status);
    expect(p.message).toContain("verified line");
    expect(p.message).not.toContain("PRIVATE");
    expect(send).not.toHaveBeenCalled();
    return { action: "send" as const, previewId: p.previewId };
  };
  return {
    owner,
    room,
    board,
    task,
    peer,
    otherBoard,
    send,
    selection,
    preview,
    prepare,
    service,
    opts,
    thread,
  };
}
it("allows a verified change consisting of one empty line", async () => {
  vi.mocked(verifyFeedbackDiff).mockResolvedValue("");
  const f = fixture();
  const result = await f.preview();
  expect(result.status).toBe("preview");
  if (result.status === "preview") {
    expect((await f.service.execute({ action: "send", previewId: result.previewId })).status).toBe("sent");
  }
});

it("routes by explicit claim, previews without sending and coalesces confirmations", async () => {
  const f = fixture();
  const request = await f.prepare();
  const results = await Promise.all([f.service.execute(request), f.service.execute(request)]);
  expect(results.map((r) => r.status)).toEqual(["sent", "sent"]);
  expect(f.send).toHaveBeenCalledExactlyOnceWith({
    threadId: f.owner.threadId,
    message: expect.stringContaining("Check this"),
  });
  expect(roomFeedbackParamsSchema.safeParse({ ...request, threadId: "different" }).success).toBe(
    false,
  );
});
it("does not infer a recipient from a nearby path or an ambiguous assignment", async () => {
  const f = fixture();
  f.selection.path = "src-other/a.ts";
  expect((await f.preview()).status).toBe("unavailable");
  f.selection.path = "src/a.ts";
  f.board.tasks.push({ ...f.task, id: randomUUID() });
  expect((await f.preview()).status).toBe("ambiguous");
  expect(f.send).not.toHaveBeenCalled();
});
it.each(["version", "removed", "moved", "reassigned", "diff", "readOnly", "new host"])(
  "invalidates the preview on %s",
  async (change) => {
    const f = fixture();
    const request = await f.prepare();
    if (change === "version") f.board.revision++;
    if (change === "removed") f.room.members[0]!.status = "removed";
    if (change === "moved") f.thread.cwd = resolve("different");
    if (change === "reassigned") f.task.ownerId = randomUUID();
    if (change === "diff") vi.mocked(verifyFeedbackDiff).mockResolvedValue(null);
    if (change === "readOnly") f.board.readOnly = true;
    const host = change === "new host" ? new RoomFeedbackService(f.opts) : f.service;
    expect(await host.execute(request)).toEqual({ status: "stale" });
    expect(f.send).not.toHaveBeenCalled();
  },
);
it("refuses a recipient when another room cannot be read", async () => {
  const f = fixture();
  f.opts.rooms = async () => {
    throw new Error("unreadable room");
  };
  expect((await f.preview()).status).toBe("unavailable");
  expect(f.send).not.toHaveBeenCalled();
});
// Each change lands after confirmation has re-read rooms and boards, during diff verification.
it.each([
  [
    "a reassignment of the task",
    (f: ReturnType<typeof fixture>) => {
      f.task.ownerThreadId = "thread-new-owner";
      f.board.revision++;
    },
  ],
  [
    "a new claim for the same path in another room",
    (f: ReturnType<typeof fixture>) => {
      f.otherBoard.tasks.push({
        ...f.task,
        id: randomUUID(),
        ownerId: f.peer.memberId,
        ownerThreadId: f.peer.threadId,
      });
      f.otherBoard.revision++;
    },
  ],
  [
    "a reset of the owner seat to a new Thread",
    (f: ReturnType<typeof fixture>) => {
      f.room.members[0]!.threadId = "thread-after-reset";
    },
  ],
])("does not deliver after %s during confirmation", async (_name, change) => {
  const f = fixture();
  const request = await f.prepare();
  vi.mocked(verifyFeedbackDiff).mockImplementationOnce(async () => {
    change(f);
    return "verified line";
  });
  expect(await f.service.execute(request)).toEqual({ status: "stale" });
  expect(f.send).not.toHaveBeenCalled();
});
it("rejects a preview that expires during the final locked recipient check", async () => {
  const f = fixture();
  const now = vi.spyOn(Date, "now").mockReturnValue(1000);
  try {
    const request = await f.prepare();
    const exclusive = f.opts.exclusive;
    f.opts.exclusive = (work) =>
      exclusive(() => {
        f.opts.api.read = async () => {
          now.mockReturnValue(301_000);
          return f.thread;
        };
        return work();
      });
    expect(await f.service.execute(request)).toEqual({ status: "stale" });
    expect(f.send).not.toHaveBeenCalled();
  } finally {
    now.mockRestore();
  }
});

it("does not send twice after a lost acknowledgement", async () => {
  const f = fixture();
  const request = await f.prepare();
  f.send.mockRejectedValueOnce(Error("receipt lost"));
  expect((await f.service.execute(request)).status).toBe("unknown");
  expect((await f.service.execute(request)).status).toBe("unknown");
  expect(f.send).toHaveBeenCalledTimes(1);
});
