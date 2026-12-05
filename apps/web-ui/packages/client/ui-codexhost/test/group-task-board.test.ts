// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GroupMessage, GroupRoom, GroupTask } from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { groupsApi } from "../src/client/groups/api.ts";
import {
  filterGroupTasks,
  GroupTaskBoard,
  sortGroupTasks,
  summarizeGroupTasks,
} from "../src/client/groups/GroupTaskBoard.tsx";
import { en as groupsEn, zh as groupsZh } from "../src/client/groups/locales.ts";
import { GroupStore } from "../src/client/groups/store.ts";
import {
  collectTaskDisplayArtifacts,
  inferClientTaskArtifactKind,
  parseTaskArtifactInput,
  resolveTaskMediaStreamUrl,
} from "../src/client/groups/task-artifacts.ts";

const ROOM_ID = "11111111-1111-4111-8111-111111111111";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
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

const mockTranslate = ((key: string, params?: Record<string, string>) => {
  if (!params) return key;
  const suffix = Object.entries(params)
    .map(([k, v]) => `${k}=${v}`)
    .join(",");
  return `${key}(${suffix})`;
}) as unknown as TranslateNS<"codexhostGroups">;

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = "";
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
});

describe("GroupTaskBoard DOM", () => {
  it("renders delegation lineage, progress notes, source seq, filters, and follow-up action", () => {
    const room = makeRoom({ boardVersion: 3 });
    const store = makeGroupStore();
    const onFollowUpTask = vi.fn();
    const tasks = [
      makeTask(1, {
        title: "Verify retry backoff",
        status: "in_progress",
        needsHuman: true,
        assigneeMemberId: ALICE_ID,
        assignedByType: "agent",
        assignedByMemberId: BOB_ID,
        progressNote: "Waiting on prod logs",
        sourceMessageSeq: 2,
      }),
      makeTask(2, {
        title: "Ship schema migration",
        status: "done",
        completedAt: "2026-12-01T11:00:00.000Z",
      }),
    ];

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        createElement(GroupTaskBoard, {
          room,
          tasks,
          loading: false,
          error: null,
          groupStore: store,
          onClose: () => {},
          onFollowUpTask,
          t: mockTranslate,
        }),
      );
    });

    const cards = container.querySelectorAll("article[data-task-id]");
    expect(cards).toHaveLength(2);
    expect(cards[0]?.getAttribute("data-task-id")).toBe("00000000-0000-4000-8000-000000000001");
    expect(cards[0]?.getAttribute("data-task-status")).toBe("in_progress");
    expect(container.textContent).toContain("Verify retry backoff");
    expect(container.textContent).toContain("Waiting on prod logs");
    expect(container.textContent).toContain("board.assignedBy(assigner=Bob)");
    expect(container.textContent).toContain("board.sourceSeq(seq=2)");
    expect(container.textContent).toContain("Ship schema migration");

    // Click follow-up button on task #1.
    const pingBtn = [...container.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "board.pingAssignee",
    );
    expect(pingBtn).toBeDefined();
    act(() => {
      pingBtn!.click();
    });
    expect(onFollowUpTask).toHaveBeenCalledTimes(1);
    expect(onFollowUpTask.mock.calls[0]?.[0]?.shortId).toBe(1);
    expect(onFollowUpTask.mock.calls[0]?.[1]?.memberId).toBe(ALICE_ID);

    // Filter to Done tab -> only task #2 remains visible.
    const doneTab = [...container.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("board.filter.done"),
    );
    expect(doneTab).toBeDefined();
    act(() => {
      doneTab!.click();
    });
    const doneCards = container.querySelectorAll("article[data-task-id]");
    expect(doneCards).toHaveLength(1);
    expect(doneCards[0]?.getAttribute("data-task-id")).toBe("00000000-0000-4000-8000-000000000002");

    act(() => {
      root.unmount();
    });
  });

  it("opens detail modal, previews images/videos, opens files, and saves detail & artifacts", async () => {
    const room = makeRoom({ boardVersion: 5 });
    const store = makeGroupStore();
    const onOpenFile = vi.fn();
    const sourceMessage: GroupMessage = {
      roomId: ROOM_ID,
      seq: 2,
      messageId: "msg-2",
      senderType: "agent",
      senderMemberId: BOB_ID,
      senderHandle: "bob",
      senderName: "Bob",
      senderThreadId: "thread-bob",
      content: "Attached screenshot and logs for verification.",
      mentionedMemberIds: [],
      hopCount: 0,
      createdAt: "2026-12-01T10:05:00.000Z",
      attachments: [
        {
          kind: "image",
          attachmentId: "att-shot-1",
          name: "from-msg.png",
          path: "shots/from-msg.png",
          bytes: 512,
        },
        {
          kind: "file",
          attachmentId: "att-dup",
          name: "report.md",
          path: "docs/report.md",
          bytes: 128,
        },
      ],
    };

    const task = makeTask(1, {
      title: "Verify release bundle",
      status: "in_progress",
      assigneeMemberId: ALICE_ID,
      sourceMessageSeq: 2,
      detail: "## Release Checklist\n- Smoke test passed\n- Ready for human review",
      artifacts: [
        { path: "shots/home.png", label: "Home UI", kind: "image" },
        { path: "clips/demo.mp4", label: "Walkthrough", kind: "video" },
        { path: "docs/report.md", label: "QA Report", kind: "file" },
        { path: "audio/voice.mp3", label: "Voice Note", kind: "audio" },
      ],
    });

    const updateSpy = vi.spyOn(store, "updateTask").mockResolvedValue(task);

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        createElement(GroupTaskBoard, {
          room,
          tasks: [task],
          messages: [sourceMessage],
          loading: false,
          error: null,
          groupStore: store,
          cwdOfThread: () => "/workspace/demo",
          onOpenFile,
          onClose: () => {},
          t: mockTranslate,
        }),
      );
    });

    // Card shows summary preview + 3 quick artifact chips + "+2" overflow badge (4 explicit + 1 unique msg attachment).
    expect(container.textContent).toContain("Release Checklist");
    const chips = container.querySelectorAll("button[data-task-artifact-chip]");
    expect(chips).toHaveLength(3);
    expect(container.textContent).toContain("board.moreArtifacts(count=2)");

    // Clicking the video chip opens the inline media lightbox with a <video> element.
    const videoChip = container.querySelector(
      'button[data-task-artifact-chip="video"]',
    ) as HTMLButtonElement | null;
    expect(videoChip).not.toBeNull();
    act(() => {
      videoChip!.click();
    });
    const mediaLightbox = document.querySelector('[data-task-media-lightbox="video"]');
    expect(mediaLightbox).not.toBeNull();
    const videoEl = mediaLightbox?.querySelector("video");
    expect(videoEl?.getAttribute("src")).toContain("/api/workspace-file/media");
    expect(videoEl?.getAttribute("src")).toContain("clips%2Fdemo.mp4");
    const closeMediaBtn = mediaLightbox?.querySelector(
      'button[aria-label="close"]',
    ) as HTMLButtonElement | null;
    expect(closeMediaBtn).not.toBeNull();
    act(() => {
      closeMediaBtn!.click();
    });
    expect(document.querySelector('[data-task-media-lightbox="video"]')).toBeNull();

    // Clicking the file chip invokes onOpenFile.
    const fileChip = container.querySelector(
      'button[data-task-artifact-chip="file"]',
    ) as HTMLButtonElement | null;
    expect(fileChip).not.toBeNull();
    act(() => {
      fileChip!.click();
    });
    expect(onOpenFile).toHaveBeenCalledTimes(1);
    expect(onOpenFile.mock.calls[0]?.[0]).toBe("docs/report.md");

    // Clicking the image chip opens the image lightbox.
    const imageChip = container.querySelector(
      'button[data-task-artifact-chip="image"]',
    ) as HTMLButtonElement | null;
    expect(imageChip).not.toBeNull();
    act(() => {
      imageChip!.click();
    });
    const imageLightbox = document.querySelector('div[role="dialog"][aria-label="Home UI"]');
    expect(imageLightbox).not.toBeNull();
    act(() => {
      (imageLightbox as HTMLElement).click();
    });

    // Clicking the task title opens the detail modal showing markdown summary, all 5 artifacts, and source message excerpt.
    const titleBtn = [...container.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "Verify release bundle",
    );
    expect(titleBtn).toBeDefined();
    act(() => {
      titleBtn!.click();
    });
    const detailMarkdown = document.querySelector('[data-task-detail-markdown="true"]');
    expect(detailMarkdown).not.toBeNull();
    expect(detailMarkdown?.textContent).toContain("Release Checklist");
    const detailArtifacts = document.querySelectorAll(
      '[data-task-detail-artifacts="true"] [data-artifact-kind]',
    );
    expect(detailArtifacts).toHaveLength(5);
    expect(document.body.textContent).toContain("Attached screenshot and logs for verification.");

    // Edit summary and save -> calls store.updateTask with updated detail.
    const editSummaryBtn = [...document.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "board.detail.editSummary",
    );
    expect(editSummaryBtn).toBeDefined();
    act(() => {
      editSummaryBtn!.click();
    });
    const detailTextarea = document.querySelector(
      'textarea[aria-label="board.detail.summaryTitle"]',
    ) as HTMLTextAreaElement | null;
    expect(detailTextarea).not.toBeNull();
    const nativeSetter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )?.set;
    act(() => {
      nativeSetter?.call(detailTextarea, "## Updated\nReady to ship.");
      detailTextarea!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const saveBtn = [...document.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "save",
    );
    expect(saveBtn).toBeDefined();
    await act(async () => {
      saveBtn!.click();
      await Promise.resolve();
    });
    expect(updateSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        roomId: ROOM_ID,
        taskId: task.taskId,
        detail: "## Updated\nReady to ship.",
      }),
    );

    act(() => {
      root.unmount();
    });
  });
});

describe("task-artifacts helpers", () => {
  it("infers artifact kinds, parses pipe labels, rejects unsafe schemes, and merges/deduplicates artifacts", () => {
    expect(inferClientTaskArtifactKind("shots/ui.PNG")).toBe("image");
    expect(inferClientTaskArtifactKind("recordings/clip.mov")).toBe("video");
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
});
