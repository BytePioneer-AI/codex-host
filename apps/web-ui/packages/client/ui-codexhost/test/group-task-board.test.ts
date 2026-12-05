// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GroupMessage, GroupRoom, GroupTask } from "@codexhost/shared-contracts";
import { groupsApi } from "../src/client/groups/api.ts";
import { hasComposerDraftToken } from "../src/client/groups/GroupComposer.tsx";
import {
  filterGroupTasks,
  sortGroupTasks,
  summarizeGroupTasks,
} from "../src/client/groups/GroupTaskBoard.tsx";
import { en as groupsEn, zh as groupsZh } from "../src/client/groups/locales.ts";
import { GroupStore, pruneSettledTaskWatermarks } from "../src/client/groups/store.ts";
import {
  collectTaskDisplayArtifacts,
  inferClientTaskArtifactKind,
  parseTaskArtifactInput,
  resolveTaskMediaStreamUrl,
} from "../src/client/groups/task-artifacts.ts";

const ROOM_ID = "11111111-1111-4111-8111-111111111111";
const ALICE_ID = "22222222-2222-4222-8222-222222222222";
const BOB_ID = "33333333-3333-4333-8333-333333333333";

function makeTask(shortId: number, overrides: Partial<GroupTask> = {}): GroupTask {
  return {
    taskId: `00000000-0000-4000-8000-${String(shortId).padStart(12, "0")}`,
    shortId,
    roomId: ROOM_ID,
    title: `Task ${shortId}`,
    status: "todo",
    needsHuman: false,
    createdByType: "user",
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
    ...overrides,
  };
}

function makeRoom(overrides: Partial<GroupRoom> = {}): GroupRoom {
  return {
    roomId: ROOM_ID,
    title: "Launch Squad",
    defaultCwd: "/workspace/demo",
    unmentionedPolicy: "none",
    allowAgentMentions: true,
    maxAgentHops: 5,
    rosterVersion: 1,
    memoryVersion: 0,
    boardVersion: 0,
    humanEpoch: 0,
    relayPaused: false,
    pinned: false,
    createdAt: "2026-12-01T09:00:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
    lastSeq: 3,
    members: [
      {
        memberId: ALICE_ID,
        threadId: "thread-alice",
        handle: "alice",
        displayName: "Alice",
        harnessId: "claude-code",
        status: "active",
        joinedAtSeq: 0,
        lastDeliveredSeq: 3,
        lastRosterVersion: 1,
        lastMemoryVersion: 0,
        lastBoardVersion: 0,
        createdAt: "2026-12-01T09:00:00.000Z",
      },
      {
        memberId: BOB_ID,
        threadId: "thread-bob",
        handle: "bob",
        displayName: "Bob",
        harnessId: "codex",
        status: "active",
        joinedAtSeq: 0,
        lastDeliveredSeq: 3,
        lastRosterVersion: 1,
        lastMemoryVersion: 0,
        lastBoardVersion: 0,
        createdAt: "2026-12-01T09:00:00.000Z",
      },
    ],
    ...overrides,
  };
}

function makeGroupStore(): GroupStore {
  return new GroupStore({
    selectGroupPanel: () => {},
    closeGroupPanelIfActive: () => {},
    openNativeThread: () => {},
    isGroupPanelActive: () => true,
    markMemberSessionsRead: () => {},
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe("GroupTaskBoard helpers", () => {
  it("summarizes task counts and excludes terminal tasks from needsHuman", () => {
    expect(summarizeGroupTasks([])).toEqual({
      total: 0,
      open: 0,
      inProgress: 0,
      todo: 0,
      blocked: 0,
      done: 0,
      cancelled: 0,
      needsHuman: 0,
    });

    const summary = summarizeGroupTasks([
      makeTask(1, { status: "todo", needsHuman: true }),
      makeTask(2, { status: "in_progress", needsHuman: false }),
      makeTask(3, { status: "blocked", needsHuman: true }),
      makeTask(4, { status: "done", needsHuman: true }),
      makeTask(5, { status: "cancelled", needsHuman: true }),
      makeTask(6, { status: "todo", needsHuman: false }),
    ]);

    expect(summary).toEqual({
      total: 6,
      open: 4,
      inProgress: 1,
      todo: 2,
      blocked: 1,
      done: 1,
      cancelled: 1,
      needsHuman: 2,
    });
  });

  it("sorts tasks by urgency priority, then updatedAt desc, then shortId desc without mutating input", () => {
    const input = [
      makeTask(1, { status: "cancelled", updatedAt: "2026-12-01T15:00:00.000Z" }),
      makeTask(2, { status: "done", needsHuman: true, updatedAt: "2026-12-01T14:00:00.000Z" }),
      makeTask(3, { status: "todo", updatedAt: "2026-12-01T11:00:00.000Z" }),
      makeTask(4, { status: "in_progress", updatedAt: "2026-12-01T12:00:00.000Z" }),
      makeTask(5, { status: "blocked", updatedAt: "2026-12-01T10:00:00.000Z" }),
      makeTask(6, { status: "todo", needsHuman: true, updatedAt: "2026-12-01T10:00:00.000Z" }),
      makeTask(7, {
        status: "in_progress",
        needsHuman: true,
        updatedAt: "2026-12-01T10:00:00.000Z",
      }),
      makeTask(8, { status: "blocked", needsHuman: true, updatedAt: "2026-12-01T13:00:00.000Z" }),
    ];
    const snapshotIds = input.map((task) => task.shortId);

    const sorted = sortGroupTasks(input);
    expect(input.map((task) => task.shortId)).toEqual(snapshotIds);
    expect(sorted.map((task) => task.shortId)).toEqual([8, 7, 6, 5, 4, 3, 2, 1]);
  });

  it("filters tasks across all five board views", () => {
    const tasks = [
      makeTask(1, { status: "todo", needsHuman: false }),
      makeTask(2, { status: "in_progress", needsHuman: true }),
      makeTask(3, { status: "blocked", needsHuman: false }),
      makeTask(4, { status: "done", needsHuman: true }),
      makeTask(5, { status: "cancelled", needsHuman: false }),
    ];

    expect(filterGroupTasks(tasks, "all").map((t) => t.shortId)).toEqual([1, 2, 3, 4, 5]);
    expect(filterGroupTasks(tasks, "needs_human").map((t) => t.shortId)).toEqual([2]);
    expect(filterGroupTasks(tasks, "active").map((t) => t.shortId)).toEqual([2, 3]);
    expect(filterGroupTasks(tasks, "todo").map((t) => t.shortId)).toEqual([1]);
    expect(filterGroupTasks(tasks, "done").map((t) => t.shortId)).toEqual([4, 5]);
  });

  it("keeps board locale keys aligned across en and zh", () => {
    const enBoardKeys = Object.keys(groupsEn)
      .filter((key) => key.startsWith("board."))
      .sort();
    const zhBoardKeys = Object.keys(groupsZh)
      .filter((key) => key.startsWith("board."))
      .sort();
    expect(enBoardKeys.length).toBeGreaterThan(20);
    expect(zhBoardKeys).toEqual(enBoardKeys);
  });

  it("matches task draft tokens on strict boundaries", () => {
    expect(hasComposerDraftToken("Working on #12 right now", "#1")).toBe(false);
    expect(hasComposerDraftToken("Working on #1 right now", "#1")).toBe(true);
    expect(hasComposerDraftToken("Check #1, please", "#1")).toBe(true);
    expect(hasComposerDraftToken("foo#1", "#1")).toBe(false);
  });
});

describe("task-artifacts helpers", () => {
  it("infers artifact kinds, parses pipe labels, rejects unsafe schemes, and merges/deduplicates artifacts", () => {
    expect(inferClientTaskArtifactKind("shots/ui.PNG")).toBe("image");
    expect(inferClientTaskArtifactKind("recordings/clip.mov")).toBe("video");
    expect(inferClientTaskArtifactKind("recordings/demo#final.mp4")).toBe("video");
    expect(inferClientTaskArtifactKind("shots/check?v1.png")).toBe("image");
    expect(inferClientTaskArtifactKind("voice/note.mp3")).toBe("audio");
    expect(inferClientTaskArtifactKind("README.md")).toBe("file");

    expect(parseTaskArtifactInput("Demo Clip | clips/demo.mp4")).toEqual({
      path: "clips/demo.mp4",
      label: "Demo Clip",
      kind: "video",
    });
    expect(parseTaskArtifactInput("shots/a.png", "Cover")).toEqual({
      path: "shots/a.png",
      label: "Cover",
      kind: "image",
    });
    expect(parseTaskArtifactInput("javascript:alert(1)")).toBeNull();
    expect(parseTaskArtifactInput("file:///etc/passwd")).toBeNull();
    expect(parseTaskArtifactInput("   ")).toBeNull();

    const localRoom = makeRoom();
    const mediaUrl = resolveTaskMediaStreamUrl({
      baseUri: "http://127.0.0.1:4100/",
      room: localRoom,
      threadId: "thread-alice",
      cwd: "/workspace/demo",
      rawPath: "clips/demo.mp4",
    });
    expect(mediaUrl).toBe(
      "http://127.0.0.1:4100/api/workspace-file/media?sessionId=thread-alice&path=%2Fworkspace%2Fdemo%2Fclips%2Fdemo.mp4",
    );
    expect(
      resolveTaskMediaStreamUrl({
        baseUri: "http://127.0.0.1:4100/",
        room: {
          ...localRoom,
          remote: {
            peerId: "peer-1",
            peerName: "Peer",
            remoteRoomId: ROOM_ID,
            filePreview: true,
          },
        },
        threadId: "thread-alice",
        cwd: "/workspace/demo",
        rawPath: "clips/demo.mp4",
      }),
    ).toBeUndefined();

    const merged = collectTaskDisplayArtifacts({
      task: makeTask(1, {
        artifacts: [
          { path: "shots/a.png", label: "Explicit Shot", kind: "image" },
          { path: "clips/demo.mp4", kind: "video" },
        ],
      }),
      sourceMessage: {
        roomId: ROOM_ID,
        seq: 3,
        messageId: "msg-3",
        senderType: "user",
        content: "with files",
        mentionedMemberIds: [],
        hopCount: 0,
        createdAt: "2026-12-01T10:00:00.000Z",
        attachments: [
          {
            kind: "image",
            attachmentId: "dup-1",
            name: "a.png",
            path: "shots/a.png",
            bytes: 100,
          },
          {
            kind: "file",
            attachmentId: "att-2",
            name: "walkthrough.mp4",
            path: "clips/walkthrough.mp4",
            bytes: 2048,
          },
        ],
      },
      room: localRoom,
      baseUri: "http://127.0.0.1:4100/",
      threadId: "thread-alice",
      remoteProxySessionId: undefined,
      cwd: "/workspace/demo",
      allowLocalFileMedia: true,
    });
    expect(merged.map((item) => [item.source, item.kind, item.path, item.removable])).toEqual([
      ["task", "image", "shots/a.png", true],
      ["task", "video", "clips/demo.mp4", true],
      ["message", "video", "clips/walkthrough.mp4", false],
    ]);
    expect(merged[2]?.mediaUrl).toContain("/api/workspace-file/media");

    // Lone UTF-16 surrogates never throw URIError during URL construction.
    expect(() =>
      resolveTaskMediaStreamUrl({
        baseUri: "http://127.0.0.1:4100/",
        room: localRoom,
        threadId: "thread-alice",
        cwd: "/workspace/demo",
        rawPath: "clips/\uD800demo.mp4",
      }),
    ).not.toThrow();
    expect(
      resolveTaskMediaStreamUrl({
        baseUri: "http://127.0.0.1:4100/",
        room: localRoom,
        threadId: "thread-alice",
        cwd: "/workspace/demo",
        rawPath: "clips/\uD800demo.mp4",
      }),
    ).toBeUndefined();

    // Source message media attachments must use sender thread's cwd (not assignee's cwd) and omit URL when sender cwd is missing.
    const memberById = new Map(localRoom.members.map((m) => [m.memberId, m]));
    const crossCwdArtifacts = collectTaskDisplayArtifacts({
      task: makeTask(9, {
        assigneeMemberId: ALICE_ID,
        artifacts: [
          {
            path: "outputs/from-bob.mp4",
            kind: "video",
            sourceMemberId: BOB_ID,
            cwd: "/workspace/bob-wt",
          },
        ],
      }),
      sourceMessage: {
        roomId: ROOM_ID,
        seq: 4,
        messageId: "msg-4",
        senderType: "agent",
        senderMemberId: BOB_ID,
        senderThreadId: "thread-bob",
        content: "video attached",
        mentionedMemberIds: [],
        hopCount: 0,
        createdAt: "2026-12-01T10:00:00.000Z",
        attachments: [
          {
            kind: "file",
            attachmentId: "att-bob-vid",
            name: "sender.mp4",
            path: "clips/sender.mp4",
            bytes: 1024,
          },
        ],
      },
      room: localRoom,
      baseUri: "http://127.0.0.1:4100/",
      threadId: "thread-alice",
      remoteProxySessionId: undefined,
      cwd: "/workspace/alice-wt",
      memberById,
      cwdOfThread: (tid) => (tid === "thread-alice" ? "/workspace/alice-wt" : undefined),
      allowLocalFileMedia: true,
    });
    expect(crossCwdArtifacts).toHaveLength(2);
    expect(crossCwdArtifacts[0]).toMatchObject({
      path: "outputs/from-bob.mp4",
      threadId: "thread-bob",
      cwd: "/workspace/bob-wt",
    });
    expect(crossCwdArtifacts[0]?.mediaUrl).toContain(
      "%2Fworkspace%2Fbob-wt%2Foutputs%2Ffrom-bob.mp4",
    );
    expect(crossCwdArtifacts[1]).toMatchObject({
      source: "message",
      path: "clips/sender.mp4",
      kind: "video",
      threadId: "thread-bob",
      unresolvedRelativeOrigin: true,
    });
    expect(crossCwdArtifacts[1]?.mediaUrl).toBeUndefined();

    // Same relative path from different member worktrees must NOT be deduplicated away.
    const distinctWorktreeArtifacts = collectTaskDisplayArtifacts({
      task: makeTask(11, {
        assigneeMemberId: ALICE_ID,
        artifacts: [
          {
            path: "shots/a.png",
            label: "Bob Shot",
            kind: "image",
            sourceMemberId: BOB_ID,
            cwd: "/workspace/bob-wt",
          },
        ],
      }),
      sourceMessage: {
        roomId: ROOM_ID,
        seq: 6,
        messageId: "msg-6",
        senderType: "agent",
        senderMemberId: ALICE_ID,
        senderThreadId: "thread-alice",
        content: "alice shot",
        mentionedMemberIds: [],
        hopCount: 0,
        createdAt: "2026-12-01T10:00:00.000Z",
        attachments: [
          {
            kind: "image",
            attachmentId: "att-alice-shot",
            name: "a.png",
            path: "shots/a.png",
            bytes: 128,
          },
        ],
      },
      room: localRoom,
      baseUri: "http://127.0.0.1:4100/",
      threadId: "thread-alice",
      remoteProxySessionId: undefined,
      cwd: "/workspace/alice-wt",
      memberById,
      cwdOfThread: (tid) =>
        tid === "thread-alice"
          ? "/workspace/alice-wt"
          : tid === "thread-bob"
            ? "/workspace/bob-wt"
            : undefined,
      allowLocalFileMedia: true,
    });
    expect(distinctWorktreeArtifacts).toHaveLength(2);
    expect(distinctWorktreeArtifacts.map((item) => [item.source, item.cwd, item.path])).toEqual([
      ["task", "/workspace/bob-wt", "shots/a.png"],
      ["message", "/workspace/alice-wt", "shots/a.png"],
    ]);

    // Same file referenced as relative path in task and absolute path in source message must deduplicate.
    const sameFileRelativeAndAbs = collectTaskDisplayArtifacts({
      task: makeTask(11, {
        artifacts: [
          {
            path: "shots/a.png",
            label: "Task shot",
            kind: "image",
            sourceMemberId: ALICE_ID,
            cwd: "/workspace/demo",
          },
        ],
      }),
      sourceMessage: {
        roomId: ROOM_ID,
        seq: 11,
        messageId: "msg-11",
        senderType: "agent",
        senderMemberId: ALICE_ID,
        senderThreadId: "thread-alice",
        content: "absolute path shot",
        mentionedMemberIds: [],
        hopCount: 0,
        createdAt: "2026-12-01T10:00:00.000Z",
        attachments: [
          {
            kind: "image",
            attachmentId: "att-abs-shot",
            name: "a.png",
            path: "/workspace/demo/shots/a.png",
            bytes: 128,
          },
        ],
      },
      room: localRoom,
      baseUri: "http://127.0.0.1:4100/",
      threadId: "thread-alice",
      remoteProxySessionId: undefined,
      cwd: "/workspace/demo",
      memberById,
      cwdOfThread: () => "/workspace/demo",
      allowLocalFileMedia: true,
    });
    expect(sameFileRelativeAndAbs).toHaveLength(1);
    expect(sameFileRelativeAndAbs[0]?.source).toBe("task");

    // POSIX filenames containing literal backslashes remain distinct from slash-separated paths,
    // while Windows drive-prefixed paths still normalize separators for deduplication.
    const posixBackslashDistinct = collectTaskDisplayArtifacts({
      task: makeTask(11, {
        artifacts: [
          { path: "/workspace/demo/a\\b.png", label: "Literal Backslash", kind: "image" },
          { path: "/workspace/demo/a/b.png", label: "Subdir File", kind: "image" },
        ],
      }),
      room: localRoom,
      baseUri: "http://127.0.0.1:4100/",
      threadId: "thread-alice",
      remoteProxySessionId: undefined,
      cwd: "/workspace/demo",
      allowLocalFileMedia: true,
    });
    expect(posixBackslashDistinct.map((item) => item.path)).toEqual([
      "/workspace/demo/a\\b.png",
      "/workspace/demo/a/b.png",
    ]);

    const windowsSeparatorDedupe = collectTaskDisplayArtifacts({
      task: makeTask(11, {
        artifacts: [
          { path: "shots/a.png", label: "Win Relative", kind: "image", cwd: "C:\\workspace\\demo" },
        ],
      }),
      sourceMessage: {
        roomId: ROOM_ID,
        seq: 12,
        messageId: "msg-12",
        senderType: "agent",
        senderMemberId: ALICE_ID,
        senderThreadId: "thread-alice",
        content: "win absolute",
        mentionedMemberIds: [],
        hopCount: 0,
        createdAt: "2026-12-01T10:00:00.000Z",
        attachments: [
          {
            kind: "image",
            attachmentId: "att-win-abs",
            name: "a.png",
            path: "C:/workspace/demo/shots/a.png",
            bytes: 128,
          },
        ],
      },
      room: { ...localRoom, defaultCwd: "C:\\workspace\\demo" },
      baseUri: "http://127.0.0.1:4100/",
      threadId: "thread-alice",
      remoteProxySessionId: undefined,
      cwd: "C:\\workspace\\demo",
      memberById,
      cwdOfThread: () => "C:\\workspace\\demo",
      allowLocalFileMedia: true,
    });
    expect(windowsSeparatorDedupe).toHaveLength(1);
    expect(windowsSeparatorDedupe[0]?.source).toBe("task");

    // Remote room source message image uses remote proxy when filePreview is enabled, and omits URL when disabled.
    const remoteRoomWithPreview: GroupRoom = {
      ...localRoom,
      remote: {
        peerId: "peer-1",
        peerName: "Peer",
        remoteRoomId: ROOM_ID,
        filePreview: true,
      },
    };
    const remoteMsg: GroupMessage = {
      roomId: ROOM_ID,
      seq: 5,
      messageId: "msg-5",
      senderType: "agent",
      senderMemberId: BOB_ID,
      senderThreadId: "thread-bob",
      content: "remote shot",
      mentionedMemberIds: [],
      hopCount: 0,
      createdAt: "2026-12-01T10:00:00.000Z",
      attachments: [
        {
          kind: "image",
          attachmentId: "remote-img-1",
          name: "shot.png",
          path: "/remote/shot.png",
          bytes: 256,
        },
      ],
    };
    const remoteEnabled = collectTaskDisplayArtifacts({
      task: makeTask(10),
      sourceMessage: remoteMsg,
      room: remoteRoomWithPreview,
      baseUri: "http://127.0.0.1:4100/",
      threadId: "thread-alice",
      remoteProxySessionId: "proxy-session-1",
      cwd: "/workspace/demo",
      allowLocalFileMedia: true,
    });
    expect(remoteEnabled[0]?.imageUrl).toContain("/api/remote-peer/file");
    expect(remoteEnabled[0]?.imageUrl).toContain("sessionId=thread-bob");
    const remoteDisabled = collectTaskDisplayArtifacts({
      task: makeTask(10),
      sourceMessage: remoteMsg,
      room: {
        ...remoteRoomWithPreview,
        remote: { ...remoteRoomWithPreview.remote!, filePreview: false },
      },
      baseUri: "http://127.0.0.1:4100/",
      threadId: "thread-alice",
      remoteProxySessionId: "proxy-session-1",
      cwd: "/workspace/demo",
      allowLocalFileMedia: true,
    });
    expect(remoteDisabled).toHaveLength(1);
    expect(remoteDisabled[0]).toMatchObject({
      source: "message",
      path: "/remote/shot.png",
      kind: "image",
    });
    expect(remoteDisabled[0]?.imageUrl).toBeUndefined();
  });
});

describe("GroupStore task board state", () => {
  it("manages task CRUD, board toggle auto-load, and room deletion cleanup", async () => {
    const store = makeGroupStore();
    const room = makeRoom({ boardVersion: 1 });
    const task1 = makeTask(1, {
      title: "Draft rollout plan",
      status: "todo",
      assigneeMemberId: ALICE_ID,
    });
    const task1Done = makeTask(1, {
      title: "Draft rollout plan",
      status: "done",
      assigneeMemberId: ALICE_ID,
      completedAt: "2026-12-01T12:00:00.000Z",
    });

    const listSpy = vi.spyOn(groupsApi, "listTasks").mockResolvedValue({
      roomId: ROOM_ID,
      boardVersion: 1,
      updatedAt: "2026-12-01T10:00:00.000Z",
      tasks: [task1],
    });
    vi.spyOn(groupsApi, "createTask").mockResolvedValue({
      room: { ...room, boardVersion: 2 },
      boardVersion: 2,
      task: makeTask(2, { title: "Check metrics" }),
    });
    vi.spyOn(groupsApi, "updateTask").mockResolvedValue({
      room: { ...room, boardVersion: 3 },
      boardVersion: 3,
      task: task1Done,
    });
    vi.spyOn(groupsApi, "deleteTask").mockResolvedValue({
      room: { ...room, boardVersion: 4 },
      boardVersion: 4,
      deleted: true,
    });
    vi.spyOn(groupsApi, "delete").mockResolvedValue({ deleted: true });

    store.store.update((draft) => {
      draft.rooms = [room];
      draft.activeRoomId = ROOM_ID;
      draft.taskBoardOpen = false;
    });

    store.toggleTaskBoard();
    expect(store.store.getSnapshot().taskBoardOpen).toBe(true);
    await vi.waitFor(() => {
      expect(listSpy).toHaveBeenCalledWith({ roomId: ROOM_ID });
      expect(store.store.getSnapshot().tasksByRoom[ROOM_ID]).toEqual([task1]);
    });
    expect(store.store.getSnapshot().boardVersionByRoom[ROOM_ID]).toBe(1);

    await store.createTask({ roomId: ROOM_ID, title: "Check metrics" });
    expect(store.store.getSnapshot().tasksByRoom[ROOM_ID]?.map((t) => t.shortId)).toEqual([1, 2]);
    expect(store.store.getSnapshot().boardVersionByRoom[ROOM_ID]).toBe(2);

    await store.updateTask({ roomId: ROOM_ID, taskId: task1.taskId, status: "done" });
    expect(store.store.getSnapshot().tasksByRoom[ROOM_ID]?.[0]?.status).toBe("done");
    expect(store.store.getSnapshot().boardVersionByRoom[ROOM_ID]).toBe(3);

    const deleted = await store.deleteTask({ roomId: ROOM_ID, taskId: task1.taskId });
    expect(deleted).toBe(true);
    expect(store.store.getSnapshot().tasksByRoom[ROOM_ID]?.map((t) => t.shortId)).toEqual([2]);
    expect(store.store.getSnapshot().boardVersionByRoom[ROOM_ID]).toBe(4);

    await store.deleteRoom(ROOM_ID);
    const afterDelete = store.store.getSnapshot();
    expect(afterDelete.tasksByRoom[ROOM_ID]).toBeUndefined();
    expect(afterDelete.boardVersionByRoom[ROOM_ID]).toBeUndefined();
    expect(afterDelete.tasksErrorByRoom[ROOM_ID]).toBeUndefined();
  });

  it("coalesces concurrent loadTasks calls and re-fetches once when marked stale", async () => {
    const store = makeGroupStore();
    let resolveFirst!: (value: {
      roomId: string;
      boardVersion: number;
      updatedAt: string;
      tasks: GroupTask[];
    }) => void;
    const firstPromise = new Promise<{
      roomId: string;
      boardVersion: number;
      updatedAt: string;
      tasks: GroupTask[];
    }>((resolve) => {
      resolveFirst = resolve;
    });

    const listSpy = vi
      .spyOn(groupsApi, "listTasks")
      .mockReturnValueOnce(firstPromise)
      .mockResolvedValueOnce({
        roomId: ROOM_ID,
        boardVersion: 2,
        updatedAt: "2026-12-01T11:00:00.000Z",
        tasks: [makeTask(1, { status: "in_progress" })],
      });

    const p1 = store.loadTasks(ROOM_ID);
    const p2 = store.loadTasks(ROOM_ID);
    expect(p2).toBe(p1);
    expect(listSpy).toHaveBeenCalledTimes(1);

    resolveFirst({
      roomId: ROOM_ID,
      boardVersion: 1,
      updatedAt: "2026-12-01T10:00:00.000Z",
      tasks: [makeTask(1, { status: "todo" })],
    });
    await p1;

    await vi.waitFor(() => {
      expect(listSpy).toHaveBeenCalledTimes(2);
      expect(store.store.getSnapshot().boardVersionByRoom[ROOM_ID]).toBe(2);
      expect(store.store.getSnapshot().tasksByRoom[ROOM_ID]?.[0]?.status).toBe("in_progress");
    });
  });

  it("dedupes in-flight loadTasks without extra refetch and ignores stale listTasks snapshots", async () => {
    const store = makeGroupStore();
    const room = makeRoom({ boardVersion: 1 });
    const task1 = makeTask(1, { status: "todo" });
    const task2 = makeTask(2, { status: "in_progress" });

    let resolveList!: (value: {
      roomId: string;
      boardVersion: number;
      updatedAt: string;
      tasks: GroupTask[];
    }) => void;
    const listPromise = new Promise<{
      roomId: string;
      boardVersion: number;
      updatedAt: string;
      tasks: GroupTask[];
    }>((resolve) => {
      resolveList = resolve;
    });
    const listSpy = vi.spyOn(groupsApi, "listTasks").mockReturnValueOnce(listPromise);

    // dedupeInflight: true reuses the in-flight promise without triggering a follow-up fetch.
    const p1 = store.loadTasks(ROOM_ID);
    const p2 = store.loadTasks(ROOM_ID, { dedupeInflight: true });
    expect(p2).toBe(p1);
    expect(listSpy).toHaveBeenCalledTimes(1);

    resolveList({
      roomId: ROOM_ID,
      boardVersion: 1,
      updatedAt: "2026-12-01T10:00:00.000Z",
      tasks: [task1],
    });
    await p1;
    await Promise.resolve();
    expect(listSpy).toHaveBeenCalledTimes(1);

    // A stale listTasks response (v1) resolving after createTask (v2) and deleteTask (v3) must not revert or resurrect tasks.
    let resolveStaleList!: (value: {
      roomId: string;
      boardVersion: number;
      updatedAt: string;
      tasks: GroupTask[];
    }) => void;
    const staleListPromise = new Promise<{
      roomId: string;
      boardVersion: number;
      updatedAt: string;
      tasks: GroupTask[];
    }>((resolve) => {
      resolveStaleList = resolve;
    });
    let resolveResyncList!: (value: {
      roomId: string;
      boardVersion: number;
      updatedAt: string;
      tasks: GroupTask[];
    }) => void;
    const resyncListPromise = new Promise<{
      roomId: string;
      boardVersion: number;
      updatedAt: string;
      tasks: GroupTask[];
    }>((resolve) => {
      resolveResyncList = resolve;
    });
    listSpy.mockReturnValueOnce(staleListPromise).mockReturnValueOnce(resyncListPromise);
    vi.spyOn(groupsApi, "createTask").mockResolvedValue({
      room: { ...room, boardVersion: 2 },
      boardVersion: 2,
      task: task2,
    });
    vi.spyOn(groupsApi, "deleteTask").mockResolvedValue({
      room: { ...room, boardVersion: 3 },
      boardVersion: 3,
      deleted: true,
    });

    const staleCall = store.loadTasks(ROOM_ID);
    await store.createTask({ roomId: ROOM_ID, title: "Task 2" });
    await store.deleteTask({ roomId: ROOM_ID, taskId: task1.taskId });

    resolveStaleList({
      roomId: ROOM_ID,
      boardVersion: 1,
      updatedAt: "2026-12-01T10:00:00.000Z",
      tasks: [task1],
    });
    await staleCall;

    // Before the follow-up resync resolves, stale v1 must already have been ignored.
    const snapBeforeResync = store.store.getSnapshot();
    expect(snapBeforeResync.boardVersionByRoom[ROOM_ID]).toBe(3);
    expect(snapBeforeResync.tasksByRoom[ROOM_ID]?.map((t) => [t.shortId, t.status])).toEqual([
      [2, "in_progress"],
    ]);

    resolveResyncList({
      roomId: ROOM_ID,
      boardVersion: 4,
      updatedAt: "2026-12-01T10:04:00.000Z",
      tasks: [{ ...task2, status: "done" }],
    });
    await vi.waitFor(() => {
      const snap = store.store.getSnapshot();
      expect(snap.boardVersionByRoom[ROOM_ID]).toBe(4);
      expect(snap.tasksByRoom[ROOM_ID]?.map((t) => [t.shortId, t.status])).toEqual([[2, "done"]]);
    });
  });

  it("keeps deleted-task watermark across full snapshot loads so late updateTask responses cannot resurrect deleted tasks", async () => {
    const store = makeGroupStore();
    const room = makeRoom({ boardVersion: 1 });
    const task1 = makeTask(1, { status: "todo", title: "Task 1" });
    const task2 = makeTask(2, { status: "in_progress", title: "Task 2" });

    store.store.update((draft) => {
      draft.rooms = [room];
      draft.tasksByRoom[ROOM_ID] = [task1, task2];
      draft.boardVersionByRoom[ROOM_ID] = 1;
    });

    let resolveLateUpdate!: (value: {
      room: GroupRoom;
      boardVersion: number;
      task: GroupTask;
    }) => void;
    const lateUpdatePromise = new Promise<{
      room: GroupRoom;
      boardVersion: number;
      task: GroupTask;
    }>((resolve) => {
      resolveLateUpdate = resolve;
    });

    vi.spyOn(groupsApi, "updateTask")
      .mockReturnValueOnce(lateUpdatePromise)
      .mockResolvedValueOnce({
        room: { ...room, boardVersion: 4 },
        boardVersion: 4,
        task: { ...task2, title: "Task 2 updated" },
      });
    vi.spyOn(groupsApi, "deleteTask").mockResolvedValue({
      room: { ...room, boardVersion: 3 },
      boardVersion: 3,
      deleted: true,
    });
    vi.spyOn(groupsApi, "listTasks").mockResolvedValue({
      roomId: ROOM_ID,
      boardVersion: 3,
      updatedAt: "2026-12-01T10:03:00.000Z",
      tasks: [task2],
    });

    // Start updateTask(task1) that will resolve late with v2.
    const lateUpdateCall = store.updateTask({
      roomId: ROOM_ID,
      taskId: task1.taskId,
      title: "Stale edit on deleted task",
    });

    // Delete task1 at v3 and complete a full snapshot reload at v3.
    await store.deleteTask({ roomId: ROOM_ID, taskId: task1.taskId });
    await store.loadTasks(ROOM_ID);
    expect(store.store.getSnapshot().tasksByRoom[ROOM_ID]?.map((t) => t.shortId)).toEqual([2]);

    // Late v2 updateTask response for task1 arrives AFTER full snapshot load -> must NOT resurrect task1.
    resolveLateUpdate({
      room: { ...room, boardVersion: 2 },
      boardVersion: 2,
      task: { ...task1, title: "Stale edit on deleted task" },
    });
    await lateUpdateCall;

    expect(store.store.getSnapshot().tasksByRoom[ROOM_ID]?.map((t) => t.shortId)).toEqual([2]);
    expect(store.store.getSnapshot().boardVersionByRoom[ROOM_ID]).toBe(3);

    // Other tasks still update normally at v4.
    await store.updateTask({
      roomId: ROOM_ID,
      taskId: task2.taskId,
      title: "Task 2 updated",
    });
    expect(store.store.getSnapshot().tasksByRoom[ROOM_ID]?.map((t) => t.title)).toEqual([
      "Task 2 updated",
    ]);
    expect(store.store.getSnapshot().boardVersionByRoom[ROOM_ID]).toBe(4);
  });

  it("rejects delayed createTask responses superseded by a newer full snapshot while keeping concurrent creates without one", async () => {
    // Case 1: Full snapshot at v3 omits task A -> delayed createTask(A, v2) must NOT resurrect A.
    const store1 = makeGroupStore();
    const room = makeRoom({ boardVersion: 1 });
    const taskA = makeTask(1, { status: "todo", title: "Task A" });
    const taskB = makeTask(2, { status: "todo", title: "Task B" });

    store1.store.update((draft) => {
      draft.rooms = [room];
      draft.tasksByRoom[ROOM_ID] = [];
      draft.boardVersionByRoom[ROOM_ID] = 1;
    });

    let resolveLateCreate1!: (value: {
      room: GroupRoom;
      boardVersion: number;
      task: GroupTask;
    }) => void;
    const lateCreatePromise1 = new Promise<{
      room: GroupRoom;
      boardVersion: number;
      task: GroupTask;
    }>((resolve) => {
      resolveLateCreate1 = resolve;
    });

    vi.spyOn(groupsApi, "createTask").mockReturnValueOnce(lateCreatePromise1);
    vi.spyOn(groupsApi, "listTasks").mockResolvedValueOnce({
      roomId: ROOM_ID,
      boardVersion: 3,
      updatedAt: "2026-12-01T10:03:00.000Z",
      tasks: [],
    });

    const lateCreateCall1 = store1.createTask({ roomId: ROOM_ID, title: "Task A" });
    await store1.loadTasks(ROOM_ID);
    expect(store1.store.getSnapshot().boardVersionByRoom[ROOM_ID]).toBe(3);
    expect(store1.store.getSnapshot().tasksByRoom[ROOM_ID]).toEqual([]);

    resolveLateCreate1({
      room: { ...room, boardVersion: 2 },
      boardVersion: 2,
      task: taskA,
    });
    await lateCreateCall1;
    expect(store1.store.getSnapshot().tasksByRoom[ROOM_ID]).toEqual([]);
    expect(store1.store.getSnapshot().boardVersionByRoom[ROOM_ID]).toBe(3);

    // Case 2: Without an authoritative v3 full snapshot, concurrent createTask(A, v2) arriving after
    // createTask(B, v3) must still merge A into the board.
    const store2 = makeGroupStore();
    store2.store.update((draft) => {
      draft.rooms = [room];
      draft.tasksByRoom[ROOM_ID] = [];
      draft.boardVersionByRoom[ROOM_ID] = 1;
    });

    let resolveLateCreate2!: (value: {
      room: GroupRoom;
      boardVersion: number;
      task: GroupTask;
    }) => void;
    const lateCreatePromise2 = new Promise<{
      room: GroupRoom;
      boardVersion: number;
      task: GroupTask;
    }>((resolve) => {
      resolveLateCreate2 = resolve;
    });

    vi.spyOn(groupsApi, "createTask")
      .mockReturnValueOnce(lateCreatePromise2)
      .mockResolvedValueOnce({
        room: { ...room, boardVersion: 3 },
        boardVersion: 3,
        task: taskB,
      });

    const lateCreateCall2 = store2.createTask({ roomId: ROOM_ID, title: "Task A" });
    await store2.createTask({ roomId: ROOM_ID, title: "Task B" });
    resolveLateCreate2({
      room: { ...room, boardVersion: 2 },
      boardVersion: 2,
      task: taskA,
    });
    await lateCreateCall2;

    expect(store2.store.getSnapshot().tasksByRoom[ROOM_ID]?.map((t) => t.shortId)).toEqual([1, 2]);
    expect(store2.store.getSnapshot().boardVersionByRoom[ROOM_ID]).toBe(3);
  });

  it("prunes stale deletion records only after in-flight mutations settle while still blocking stale deltas", async () => {
    const store = makeGroupStore();
    const room = makeRoom({ boardVersion: 1 });
    const task1 = makeTask(1, { status: "todo", title: "Task 1" });
    const task2 = makeTask(2, { status: "todo", title: "Task 2" });

    store.store.update((draft) => {
      draft.rooms = [room];
      draft.tasksByRoom[ROOM_ID] = [task1, task2];
      draft.boardVersionByRoom[ROOM_ID] = 1;
    });

    let resolveLateUpdate!: (value: {
      room: GroupRoom;
      boardVersion: number;
      task: GroupTask;
    }) => void;
    const lateUpdatePromise = new Promise<{
      room: GroupRoom;
      boardVersion: number;
      task: GroupTask;
    }>((resolve) => {
      resolveLateUpdate = resolve;
    });

    vi.spyOn(groupsApi, "updateTask")
      .mockReturnValueOnce(lateUpdatePromise)
      .mockResolvedValueOnce({
        room: { ...room, boardVersion: 6 },
        boardVersion: 6,
        task: { ...task2, title: "Task 2 after prune" },
      });
    vi.spyOn(groupsApi, "deleteTask").mockResolvedValueOnce({
      room: { ...room, boardVersion: 3 },
      boardVersion: 3,
      deleted: true,
    });
    vi.spyOn(groupsApi, "listTasks")
      .mockResolvedValueOnce({
        roomId: ROOM_ID,
        boardVersion: 4,
        updatedAt: "2026-12-01T10:04:00.000Z",
        tasks: [task2],
      })
      .mockResolvedValueOnce({
        roomId: ROOM_ID,
        boardVersion: 5,
        updatedAt: "2026-12-01T10:05:00.000Z",
        tasks: [task2],
      });

    // Start an update on task1, delete task1, and receive full snapshot v4 while update is still in flight.
    const lateUpdateCall = store.updateTask({
      roomId: ROOM_ID,
      taskId: task1.taskId,
      title: "Late stale edit",
    });
    await store.deleteTask({ roomId: ROOM_ID, taskId: task1.taskId });
    await store.loadTasks(ROOM_ID);

    // Delayed v2 update arrives after v4 snapshot -> must NOT resurrect task1.
    resolveLateUpdate({
      room: { ...room, boardVersion: 2 },
      boardVersion: 2,
      task: { ...task1, title: "Late stale edit" },
    });
    await lateUpdateCall;
    expect(store.store.getSnapshot().tasksByRoom[ROOM_ID]?.map((t) => t.shortId)).toEqual([2]);

    // After all in-flight mutations settle, v5 full snapshot prunes historical deleted task records cleanly.
    await store.loadTasks(ROOM_ID);
    expect(store.store.getSnapshot().boardVersionByRoom[ROOM_ID]).toBe(5);
    expect(store.store.getSnapshot().tasksByRoom[ROOM_ID]?.map((t) => t.shortId)).toEqual([2]);

    // Subsequent mutations continue working normally after pruning.
    await store.updateTask({
      roomId: ROOM_ID,
      taskId: task2.taskId,
      title: "Task 2 after prune",
    });
    expect(store.store.getSnapshot().tasksByRoom[ROOM_ID]?.map((t) => t.title)).toEqual([
      "Task 2 after prune",
    ]);
    expect(store.store.getSnapshot().boardVersionByRoom[ROOM_ID]).toBe(6);

    // Directly verify watermark pruning helper retains records while mutations are in flight
    // and prunes only settled entries <= boardVersion once quiescent.
    const deletedVersions = new Map<string, number>([
      [task1.taskId, 4],
      ["future-deleted", 7],
    ]);
    const entityVersions = new Map<string, number>([
      [task1.taskId, 2],
      [task2.taskId, 5],
      ["future-created", 7],
    ]);
    const activeTaskIds = new Set<string>([task2.taskId]);

    expect(
      pruneSettledTaskWatermarks({
        boardVersion: 5,
        activeTaskIds,
        deletedVersions,
        entityVersions,
        hasInFlightMutations: true,
      }),
    ).toBe(false);
    expect(deletedVersions.has(task1.taskId)).toBe(true);
    expect(entityVersions.has(task1.taskId)).toBe(true);

    expect(
      pruneSettledTaskWatermarks({
        boardVersion: 5,
        activeTaskIds,
        deletedVersions,
        entityVersions,
        hasInFlightMutations: false,
      }),
    ).toBe(true);
    expect([...deletedVersions.entries()]).toEqual([["future-deleted", 7]]);
    expect([...entityVersions.entries()]).toEqual([
      [task2.taskId, 5],
      ["future-created", 7],
    ]);
  });
});
