// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GroupMessage, GroupRoom, GroupTask } from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { groupsApi } from "../src/client/groups/api.ts";
import { GroupChatHeader } from "../src/client/groups/GroupChatHeader.tsx";
import { hasComposerDraftToken } from "../src/client/groups/GroupComposer.tsx";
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

  it("shows refresh error banner over cached tasks, preserves failed detail drafts, handles Escape, incremental artifacts, overlay semantics, and external media context", async () => {
    const room = makeRoom({ boardVersion: 6 });
    const store = makeGroupStore();
    const onOpenFile = vi.fn();
    const taskA = makeTask(1, {
      title: "Inspect cross-worktree clip",
      status: "in_progress",
      assigneeMemberId: ALICE_ID,
      detail: "Original summary",
      artifacts: [
        {
          path: "clips/demo#final.mp4",
          label: "Bob Clip",
          kind: "video",
          sourceMemberId: BOB_ID,
          cwd: "/workspace/bob-wt",
        },
      ],
    });
    const taskB = makeTask(2, {
      title: "Second task",
      status: "todo",
      detail: "Task B summary",
    });

    const listSpy = vi.spyOn(store, "loadTasks").mockResolvedValue();
    const updateSpy = vi
      .spyOn(store, "updateTask")
      .mockRejectedValueOnce(new Error("RPC rejected summary"))
      .mockResolvedValueOnce(taskA);

    let resolveDelete!: (deleted: boolean) => void;
    const deletePromise = new Promise<boolean>((resolve) => {
      resolveDelete = resolve;
    });
    vi.spyOn(store, "deleteTask").mockReturnValue(deletePromise);

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    const cwdOfThread = (threadId: string) =>
      threadId === "thread-bob" ? "/workspace/bob-wt" : "/workspace/alice-wt";

    act(() => {
      root.render(
        createElement(GroupTaskBoard, {
          room,
          tasks: [taskA, taskB],
          loading: false,
          error: "Network timeout",
          groupStore: store,
          cwdOfThread,
          isOverlay: true,
          onOpenFile,
          onClose: () => {},
          t: mockTranslate,
        }),
      );
    });

    // Narrow-viewport overlay renders as a modal dialog.
    const boardAside = container.querySelector("aside");
    expect(boardAside?.getAttribute("role")).toBe("dialog");
    expect(boardAside?.getAttribute("aria-modal")).toBe("true");

    // Refresh error banner appears alongside cached tasks with a retry button.
    const errorBanner = container.querySelector('[role="alert"]');
    expect(errorBanner?.textContent).toContain("Network timeout");
    expect(container.querySelectorAll("article[data-task-id]")).toHaveLength(2);
    const retryBtn = [...(errorBanner?.querySelectorAll("button") ?? [])].find(
      (btn) => btn.textContent?.trim() === "retry",
    );
    expect(retryBtn).toBeDefined();
    act(() => {
      retryBtn!.click();
    });
    expect(listSpy).toHaveBeenCalledWith(ROOM_ID);

    // Right-clicking artifact chip opens the internal file link context menu with valid MarkdownLinkMenuTarget.
    const videoChip = container.querySelector(
      'button[data-task-artifact-chip="video"]',
    ) as HTMLButtonElement | null;
    expect(videoChip).not.toBeNull();
    act(() => {
      videoChip!.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 40,
          clientY: 60,
        }),
      );
    });
    const contextMenu = document.querySelector('[role="menu"]');
    expect(contextMenu).not.toBeNull();
    const openMenuItem = contextMenu?.querySelector(
      'button[role="menuitem"]',
    ) as HTMLButtonElement | null;
    expect(openMenuItem).not.toBeNull();
    act(() => {
      openMenuItem!.click();
    });
    expect(onOpenFile).toHaveBeenCalledWith("clips/demo#final.mp4", {
      threadId: "thread-bob",
      cwd: "/workspace/bob-wt",
    });
    onOpenFile.mockClear();

    // Opening media preview and clicking external open forwards Bob's threadId & cwd.
    act(() => {
      videoChip!.click();
    });
    const mediaLightbox = document.querySelector('[data-task-media-lightbox="video"]');
    expect(mediaLightbox).not.toBeNull();
    const externalOpenBtn = [...(mediaLightbox?.querySelectorAll("button") ?? [])].find(
      (btn) => btn.textContent?.trim() === "markdown.linkMenu.openFile",
    );
    expect(externalOpenBtn).toBeDefined();
    act(() => {
      externalOpenBtn!.click();
    });
    expect(onOpenFile).toHaveBeenCalledWith("clips/demo#final.mp4", {
      threadId: "thread-bob",
      cwd: "/workspace/bob-wt",
      external: true,
    });
    const closeMediaBtn = mediaLightbox?.querySelector(
      'button[aria-label="close"]',
    ) as HTMLButtonElement | null;
    act(() => {
      closeMediaBtn?.click();
    });

    // Open Task A detail modal.
    const titleABtn = [...container.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "Inspect cross-worktree clip",
    );
    act(() => {
      titleABtn!.click();
    });

    // Edit summary -> save fails -> draft stays open and modal displays error message.
    const editSummaryBtn = [...document.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "board.detail.editSummary",
    );
    act(() => {
      editSummaryBtn!.click();
    });
    const textarea = document.querySelector(
      'textarea[aria-label="board.detail.summaryTitle"]',
    ) as HTMLTextAreaElement;
    const nativeSetter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )?.set;
    act(() => {
      nativeSetter?.call(textarea, "Unsaved draft that must survive error");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const saveBtn = [...document.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "save",
    );
    await act(async () => {
      saveBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      document.querySelector('textarea[aria-label="board.detail.summaryTitle"]'),
    ).not.toBeNull();
    expect(
      (
        document.querySelector(
          'textarea[aria-label="board.detail.summaryTitle"]',
        ) as HTMLTextAreaElement
      ).value,
    ).toBe("Unsaved draft that must survive error");
    expect(document.body.textContent).toContain("RPC rejected summary");

    // Pressing Escape inside the summary textarea cancels only summary editing and keeps modal open.
    act(() => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(document.querySelector('textarea[aria-label="board.detail.summaryTitle"]')).toBeNull();
    expect(document.querySelector('[data-task-detail-markdown="true"]')).not.toBeNull();

    // Adding an artifact sends incremental addArtifacts instead of overwriting the whole array.
    const detailModalEl = document.querySelector("[data-task-detail-modal]");
    expect(detailModalEl).not.toBeNull();
    const openAddArtifactBtn = [...detailModalEl!.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "board.detail.addArtifact",
    );
    expect(openAddArtifactBtn).toBeDefined();
    act(() => {
      openAddArtifactBtn!.click();
    });
    const pathInput = detailModalEl!.querySelector(
      'input[aria-label="board.detail.artifactPathPlaceholder"]',
    ) as HTMLInputElement;
    expect(pathInput).not.toBeNull();
    const inputSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    act(() => {
      inputSetter?.call(pathInput, "shots/new.png");
      pathInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const submitArtifactBtn = [...detailModalEl!.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "board.newAdd",
    );
    expect(submitArtifactBtn).toBeDefined();
    await act(async () => {
      submitArtifactBtn!.click();
      await Promise.resolve();
    });
    expect(updateSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        roomId: ROOM_ID,
        taskId: taskA.taskId,
        addArtifacts: [{ path: "shots/new.png", kind: "image" }],
      }),
    );

    // Start deleting Task A, close modal, open Task B before delete finishes -> Task B stays open.
    const detailDialogRoot = detailModalEl!.closest('[role="dialog"]') ?? document.body;
    const deleteBtn = [...detailDialogRoot.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "board.delete",
    );
    expect(deleteBtn).toBeDefined();
    act(() => {
      deleteBtn!.click();
    });
    const closeDetailBtn = [...detailDialogRoot.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "close",
    );
    expect(closeDetailBtn).toBeDefined();
    act(() => {
      closeDetailBtn!.click();
    });
    const titleBBtn = [...container.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "Second task",
    );
    act(() => {
      titleBBtn!.click();
    });
    expect(document.body.textContent).toContain("Task B summary");

    await act(async () => {
      resolveDelete(true);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.body.textContent).toContain("Task B summary");

    act(() => {
      root.unmount();
    });
  });

  it("renders a polite live region for task badge changes and matches task draft tokens strictly", () => {
    expect(hasComposerDraftToken("Working on #12 right now", "#1")).toBe(false);
    expect(hasComposerDraftToken("Working on #1 right now", "#1")).toBe(true);
    expect(hasComposerDraftToken("Check #1, please", "#1")).toBe(true);
    expect(hasComposerDraftToken("foo#1", "#1")).toBe(false);

    const room = makeRoom({ boardVersion: 2 });
    const store = makeGroupStore();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        createElement(GroupChatHeader, {
          room,
          sessionList: {
            ids: [],
            byId: {},
            loading: false,
            error: null,
          } as unknown as Parameters<typeof GroupChatHeader>[0]["sessionList"],
          sessionStatuses: new Map() as unknown as Parameters<
            typeof GroupChatHeader
          >[0]["sessionStatuses"],
          groupStore: store,
          taskBoardOpen: false,
          openTaskCount: 3,
          needsHumanTaskCount: 1,
          onToggleTaskBoard: () => {},
          onOpenAddMember: () => {},
          t: mockTranslate,
        }),
      );
    });

    const liveRegion = container.querySelector("[data-group-task-status-live]");
    expect(liveRegion?.getAttribute("role")).toBe("status");
    expect(liveRegion?.getAttribute("aria-live")).toBe("polite");
    expect(liveRegion?.getAttribute("aria-atomic")).toBe("true");
    expect(liveRegion?.textContent).toContain("header.tasksNeedsHumanTooltip(open=3,needsHuman=1)");

    const hiddenBadges = container.querySelectorAll('span[aria-hidden="true"]');
    expect([...hiddenBadges].some((el) => el.textContent?.trim() === "1")).toBe(true);

    act(() => {
      root.unmount();
    });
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
    expect(crossCwdArtifacts[0]?.mediaUrl).toContain(
      "%2Fworkspace%2Fbob-wt%2Foutputs%2Ffrom-bob.mp4",
    );
    expect(crossCwdArtifacts[0]?.threadId).toBe("thread-bob");
    expect(crossCwdArtifacts[1]?.mediaUrl).toBeUndefined();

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
    listSpy.mockReturnValueOnce(staleListPromise).mockResolvedValueOnce({
      roomId: ROOM_ID,
      boardVersion: 3,
      updatedAt: "2026-12-01T10:03:00.000Z",
      tasks: [task2],
    });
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

    const snap = store.store.getSnapshot();
    expect(snap.boardVersionByRoom[ROOM_ID]).toBe(3);
    expect(snap.tasksByRoom[ROOM_ID]?.map((t) => t.shortId)).toEqual([2]);
  });
});
