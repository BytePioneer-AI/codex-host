import { describe, expect, it } from "vitest";
import {
  isMainViewCoveredByPanel,
  isViewingMainSession,
  listBadgeSessions,
  ShellBadgeTracker,
  type BadgeSessionStatus,
  type BadgeRoomStatus,
  type ShellBadgeSource,
} from "../src/client/shell-badge.ts";
import {
  isViewingNotificationTarget,
  shouldDeliverShellNotification,
} from "../src/client/notifications.ts";
import type {
  ShellBadgeSession,
  ShellNotificationState,
} from "../src/client/shell-notifications.ts";

const unread = { completionUnread: true, pendingInteraction: undefined };
const pending = { completionUnread: false, pendingInteraction: { kind: "approval" } };
const summary = { displayTitle: "Session", updatedAt: 0, blank: false };
const background = { ...summary, retainedBy: {} };
const mainView = { ...summary, retainedBy: { mainView: 1 } };
const splitPane = { ...summary, retainedBy: { splitPane: 1 } };

function fixture() {
  const sessions = new Map<string, NonNullable<ReturnType<ShellBadgeSource["session"]>>>();
  const statuses = new Map<string, BadgeSessionStatus>();
  const rooms: BadgeRoomStatus[] = [];
  const delegates = new Set<string>();
  const archived = new Set<string>();
  const window = { focused: false };
  const coverage = { covered: false };
  const visibleSplitPanes = new Set<string>();
  const source: ShellBadgeSource = {
    statuses: () => statuses,
    rooms: () => rooms,
    isGroupDelegate: (id) => delegates.has(id),
    isViewingRoom: (id) => id === "selected-room",
    session: (id) => sessions.get(id),
    isArchived: (id) => archived.has(id),
    isFocused: () => window.focused,
    isMainViewCovered: () => coverage.covered,
    visibleSplitPaneSessions: () => visibleSplitPanes,
  };
  const shell = {
    settings: {
      enabled: true,
      permission: "granted",
      mode: "badge",
      badgeSupported: true,
    } as ShellNotificationState,
    counts: [] as number[],
    lists: [] as (readonly ShellBadgeSession[] | undefined)[],
  };
  const tracker = new ShellBadgeTracker(
    {
      getState: async () => shell.settings,
      setBadgeCount: async (count, sessions) => {
        shell.counts.push(count);
        shell.lists.push(sessions);
        return true;
      },
    },
    source,
  );
  return {
    source,
    sessions,
    statuses,
    rooms,
    delegates,
    archived,
    window,
    coverage,
    visibleSplitPanes,
    shell,
    tracker,
  };
}

describe("listBadgeSessions", () => {
  it("mixes unread rooms with sessions by recency after waiting sessions", () => {
    const { source, sessions, statuses, rooms, window } = fixture();
    window.focused = true;
    sessions.set("waiting", background);
    statuses.set("waiting", pending);
    sessions.set("done", { ...background, updatedAt: 3 });
    statuses.set("done", unread);
    rooms.push(
      { roomId: "selected-room", title: "Selected", unread: true, updatedAt: 8 },
      { roomId: "read", title: "Read", unread: false, updatedAt: 9 },
      { roomId: "team", title: "Team", unread: true, updatedAt: 5 },
    );
    expect(listBadgeSessions(source, new Set())).toEqual([
      { sessionId: "waiting", title: "Session", waiting: true },
      { roomId: "team", title: "Team", waiting: false },
      { sessionId: "done", title: "Session", waiting: false },
    ]);
  });

  it("counts a background room notification once and clears it on focus, read or removal", async () => {
    const { sessions, rooms, window, shell, tracker } = fixture();
    sessions.set("speaker", mainView);
    const room = { roomId: "selected-room", title: "Team", unread: false, updatedAt: 1 };
    rooms.push(room);
    await tracker.refreshSettings();
    const notify = () => tracker.record({ sessionId: "speaker", roomId: room.roomId });
    notify();
    notify();
    expect(shell.lists.at(-1)).toEqual([{ roomId: room.roomId, title: "Team", waiting: false }]);
    room.unread = true;
    tracker.sync();
    expect(shell.counts.at(-1)).toBe(1);
    window.focused = true;
    tracker.sync();
    room.unread = false;
    window.focused = false;
    tracker.sync();
    expect(shell.counts.at(-1)).toBe(0);
    notify();
    tracker.markRoomsRead([room.roomId]);
    expect(shell.counts.at(-1)).toBe(0);
    notify();
    rooms.pop();
    tracker.sync();
    rooms.push(room);
    tracker.sync();
    expect(shell.counts).toEqual([0, 1, 0, 1, 0, 1, 0]);
  });

  it("unions unread completions, pending interactions and notifications by session", () => {
    const { source, sessions, statuses } = fixture();
    for (const id of ["unread", "pending", "notified", "all", "idle"]) sessions.set(id, background);
    statuses.set("unread", unread);
    statuses.set("pending", pending);
    statuses.set("all", { ...pending, completionUnread: true });
    statuses.set("idle", { completionUnread: false, pendingInteraction: undefined });

    expect(listBadgeSessions(source, new Set(["notified", "all"]))).toHaveLength(4);
  });

  it("excludes archived, blank, missing and foreground sessions", () => {
    const { source, sessions, statuses, archived, window, coverage, visibleSplitPanes } = fixture();
    const ids = ["included", "archived", "blank", "missing", "viewing", "split"];
    for (const id of ids) statuses.set(id, pending);
    sessions.set("included", background);
    sessions.set("archived", background);
    sessions.set("blank", { ...background, blank: true });
    sessions.set("viewing", mainView);
    sessions.set("split", splitPane);
    archived.add("archived");
    window.focused = true;
    visibleSplitPanes.add("split");

    expect(listBadgeSessions(source, new Set(ids))).toHaveLength(1);
    coverage.covered = true;
    expect(listBadgeSessions(source, new Set(ids))).toHaveLength(3);
    coverage.covered = false;
    window.focused = false;
    expect(listBadgeSessions(source, new Set(ids))).toHaveLength(3);
  });

  it("counts split sessions whose panes are not displayed", () => {
    const { source, sessions, statuses, window, coverage, visibleSplitPanes } = fixture();
    const ids = ["main", "pane-a", "pane-b"];
    for (const id of ids) statuses.set(id, pending);
    sessions.set("main", mainView);
    sessions.set("pane-a", splitPane);
    sessions.set("pane-b", splitPane);
    window.focused = true;

    // A wide window displays every split pane next to the main session.
    visibleSplitPanes.add("pane-a");
    visibleSplitPanes.add("pane-b");
    expect(listBadgeSessions(source, new Set(ids))).toHaveLength(0);

    // A narrow window displays only the focused pane; pane-b keeps its splitPane reference.
    visibleSplitPanes.delete("pane-b");
    expect(listBadgeSessions(source, new Set(ids))).toHaveLength(1);

    // A covering panel or an unfocused window puts the whole main area out of view.
    coverage.covered = true;
    expect(listBadgeSessions(source, new Set(ids))).toHaveLength(3);
    coverage.covered = false;
    window.focused = false;
    expect(listBadgeSessions(source, new Set(ids))).toHaveLength(3);
  });

  it("excludes only the main view when the displayed split panes are unknown", () => {
    const { source, sessions, statuses, window } = fixture();
    const withoutSplitPanes: ShellBadgeSource = {
      statuses: source.statuses,
      session: source.session,
      isArchived: source.isArchived,
      isFocused: source.isFocused,
    };
    for (const id of ["main", "pane-a"]) statuses.set(id, pending);
    sessions.set("main", mainView);
    sessions.set("pane-a", splitPane);
    window.focused = true;

    // A splitPane reference alone does not tell whether the user sees the session.
    expect(listBadgeSessions(withoutSplitPanes, new Set())).toHaveLength(1);
  });
});

describe("isMainViewCoveredByPanel", () => {
  it("treats every active panel as replacing the conversation", () => {
    expect(isMainViewCoveredByPanel(null)).toBe(false);
    for (const panelId of ["codexhost-group-chat", "roles", "plugins", "import"]) {
      expect(isMainViewCoveredByPanel(panelId)).toBe(true);
    }
  });
});

describe("notification delivery with the badge tracker", () => {
  it("drops background main-view completion notifications when group lineage arrives, preserving interaction alerts", async () => {
    const { sessions, delegates, shell, tracker } = fixture();
    sessions.set("child", mainView);
    await tracker.refreshSettings();
    tracker.record({ sessionId: "child", kind: "turn" });
    expect(shell.counts.at(-1)).toBe(1);
    delegates.add("child");
    tracker.sync();
    expect(shell.counts.at(-1)).toBe(0);
    tracker.record({ sessionId: "child", kind: "turn" });
    expect(shell.counts.at(-1)).toBe(0);
    tracker.record({ sessionId: "child", kind: "question" });
    expect(shell.counts.at(-1)).toBe(1);
  });

  it("delivers and counts a main-view session while a panel covers it", async () => {
    const { tracker, shell, source, sessions, window, coverage } = fixture();
    const deliver = (sessionId: string): boolean =>
      shouldDeliverShellNotification({
        enabled: true,
        permission: "granted",
        visibilityState: "visible",
        hasFocus: window.focused,
        sessionId,
        isSessionInMainView: (id) => isViewingMainSession(source, id),
      });
    sessions.set("selected", mainView);
    await tracker.refreshSettings();
    window.focused = true;

    coverage.covered = true;
    expect(deliver("selected")).toBe(true);
    tracker.record("selected");
    expect(shell.counts.at(-1)).toBe(1);

    // Once the panel is gone the user sees the session, so nothing more is needed.
    coverage.covered = false;
    expect(deliver("selected")).toBe(false);
    tracker.sync();
    expect(shell.counts.at(-1)).toBe(0);
  });

  it("records badge notifications independently of banner permission when the target is unseen", async () => {
    const { tracker, shell, source, sessions, window, coverage } = fixture();
    sessions.set("selected", mainView);
    await tracker.refreshSettings();
    window.focused = true;
    coverage.covered = true;

    // Permission denied suppresses the system banner, while the view check still allows badge tracking.
    expect(
      shouldDeliverShellNotification({
        enabled: true,
        permission: "denied",
        visibilityState: "visible",
        hasFocus: window.focused,
        sessionId: "selected",
        isSessionInMainView: (id) => isViewingMainSession(source, id),
      }),
    ).toBe(false);
    expect(
      isViewingNotificationTarget({
        visibilityState: "visible",
        hasFocus: window.focused,
        sessionId: "selected",
        isSessionInMainView: (id) => isViewingMainSession(source, id),
      }),
    ).toBe(false);
    tracker.record("selected");
    expect(shell.counts.at(-1)).toBe(1);
  });
});

describe("ShellBadgeTracker", () => {
  it.each([
    { action: "mark as read", ids: ["one"] },
    { action: "mark all as read", ids: ["one", "two"] },
  ])("drops notified background sessions after $action", async ({ ids }) => {
    const { tracker, shell, sessions, statuses } = fixture();
    await tracker.refreshSettings();
    for (const id of ids) {
      sessions.set(id, background);
      statuses.set(id, unread);
      tracker.record(id);
    }
    expect(shell.counts.at(-1)).toBe(ids.length);

    for (const id of ids) statuses.delete(id);
    tracker.sync();
    expect(shell.counts.at(-1)).toBe(0);
  });

  it("sends the sessions behind the number, waiting ones first and then the latest", async () => {
    const { tracker, shell, sessions, statuses } = fixture();
    sessions.set("old", { ...background, displayTitle: "Old", updatedAt: 1 });
    sessions.set("new", { ...background, displayTitle: "New", updatedAt: 3 });
    sessions.set("asks", { ...background, displayTitle: "Asks", updatedAt: 2 });
    statuses.set("old", unread);
    statuses.set("new", unread);
    statuses.set("asks", pending);
    await tracker.refreshSettings();
    expect(shell.counts).toEqual([3]);
    expect(shell.lists.at(-1)).toEqual([
      { sessionId: "asks", title: "Asks", waiting: true },
      { sessionId: "new", title: "New", waiting: false },
      { sessionId: "old", title: "Old", waiting: false },
    ]);

    // One session is read while another finishes: the number stays, the list must not.
    statuses.delete("old");
    sessions.set("next", { ...background, displayTitle: "Next", updatedAt: 4 });
    statuses.set("next", unread);
    tracker.sync();
    expect(shell.counts).toEqual([3, 3]);
    expect(shell.lists.at(-1)?.map((session) => session.title)).toEqual(["Asks", "Next", "New"]);
  });

  it("counts a split session once its pane is narrowed out of view", async () => {
    const { tracker, shell, sessions, statuses, window, visibleSplitPanes } = fixture();
    sessions.set("pane-a", splitPane);
    sessions.set("pane-b", splitPane);
    statuses.set("pane-a", pending);
    statuses.set("pane-b", pending);
    visibleSplitPanes.add("pane-a");
    visibleSplitPanes.add("pane-b");
    window.focused = true;
    await tracker.refreshSettings();
    expect(shell.counts).toEqual([0]);

    // The displayed panes change while every session keeps its splitPane reference.
    visibleSplitPanes.delete("pane-b");
    tracker.sync();
    expect(shell.counts).toEqual([0, 1]);
  });

  it("clears a notification-only count immediately when its session disappears", async () => {
    const { tracker, shell, sessions, statuses } = fixture();
    sessions.set("selected", mainView);
    await tracker.refreshSettings();
    tracker.record("selected");
    expect(shell.counts).toEqual([0, 1]);

    sessions.delete("selected");
    statuses.set("selected", unread); // The session list can update before the status store.
    tracker.sync();
    expect(shell.counts).toEqual([0, 1, 0]);

    statuses.delete("selected");
    sessions.set("selected", mainView);
    tracker.sync();
    expect(shell.counts).toEqual([0, 1, 0]);
  });

  it("deduplicates updates and clears the badge when the window refocuses", async () => {
    const { tracker, shell, sessions, window } = fixture();
    sessions.set("selected", mainView);
    await tracker.refreshSettings();
    tracker.record("selected");
    tracker.record("selected");
    tracker.sync();
    expect(shell.counts).toEqual([0, 1]);

    window.focused = true;
    tracker.sync();
    window.focused = false;
    tracker.sync();
    expect(shell.counts).toEqual([0, 1, 0]);
  });

  it("keeps an unread main-view session counted when switching to a different session or marking read only explicitly", async () => {
    const { tracker, shell, sessions, window, coverage } = fixture();
    sessions.set("session-a", mainView);
    sessions.set("session-b", background);
    await tracker.refreshSettings();

    // A completes while covered by a panel.
    window.focused = true;
    coverage.covered = true;
    tracker.record("session-a");
    expect(shell.counts).toEqual([0, 1]);

    // Switching to B closes the panel and demotes A to background without viewing A.
    coverage.covered = false;
    sessions.set("session-a", background);
    sessions.set("session-b", mainView);
    tracker.sync();
    expect(shell.counts).toEqual([0, 1]);

    // Explicitly marking A read clears it even while B stays in the main view.
    tracker.markRead(["session-a"]);
    expect(shell.counts).toEqual([0, 1, 0]);

    // Repeating the flow and then actually reopening A also clears it on view.
    coverage.covered = true;
    sessions.set("session-a", mainView);
    sessions.set("session-b", background);
    tracker.record("session-a");
    expect(shell.counts).toEqual([0, 1, 0, 1]);

    coverage.covered = false;
    sessions.set("session-a", background);
    sessions.set("session-b", mainView);
    tracker.sync();
    expect(shell.counts).toEqual([0, 1, 0, 1]);

    sessions.set("session-a", mainView);
    sessions.set("session-b", background);
    tracker.sync();
    expect(shell.counts).toEqual([0, 1, 0, 1, 0]);
  });

  it("keeps a retained main-view session counted while a panel covers it", async () => {
    const { tracker, shell, sessions, statuses, window, coverage } = fixture();
    sessions.set("selected", mainView);
    await tracker.refreshSettings();
    tracker.record("selected");
    expect(shell.counts).toEqual([0, 1]);

    // The session stays mounted but unseen, so refocusing does not show the completion.
    coverage.covered = true;
    window.focused = true;
    tracker.sync();
    expect(shell.counts).toEqual([0, 1]);
    statuses.set("selected", unread);
    tracker.sync();
    expect(shell.counts).toEqual([0, 1]);

    // Uncovering the session shows it to the user.
    coverage.covered = false;
    tracker.sync();
    expect(shell.counts).toEqual([0, 1, 0]);
  });

  it.each([
    { action: "disabling notifications", settings: { enabled: false } },
    { action: "switching to banner", settings: { mode: "banner" } as const },
  ])("clears the count after $action", async ({ settings }) => {
    const { tracker, shell, sessions, statuses } = fixture();
    sessions.set("unread", background);
    statuses.set("unread", unread);
    await tracker.refreshSettings();
    expect(shell.counts).toEqual([1]);

    shell.settings = { ...shell.settings, ...settings };
    await tracker.refreshSettings();
    tracker.sync();
    expect(shell.counts).toEqual([1, 0]);

    shell.settings = { ...shell.settings, enabled: true, mode: "both" };
    await tracker.refreshSettings();
    expect(shell.counts).toEqual([1, 0, 1]);
  });

  it("silences routine group member completions and in-flight room unread badges while preserving approvals, errors, and settled rooms (#3441)", async () => {
    const base = fixture();
    const groupMembers = new Set(["member-a", "member-b"]);
    let muted = true;
    const source: ShellBadgeSource = {
      ...base.source,
      isGroupMemberSession: (id) => groupMembers.has(id),
      muteGroupMemberNotifications: () => muted,
    };
    const tracker = new ShellBadgeTracker(
      {
        getState: async () => base.shell.settings,
        setBadgeCount: async (count, sessions) => {
          base.shell.counts.push(count);
          base.shell.lists.push(sessions);
          return true;
        },
      },
      source,
    );
    base.sessions.set("member-a", mainView);
    base.sessions.set("member-b", background);
    base.sessions.set("solo", background);
    const room: {
      roomId: string;
      title: string;
      unread: boolean;
      updatedAt: number;
      running: boolean;
    } = {
      roomId: "team-room",
      title: "Team",
      unread: true,
      updatedAt: 5,
      running: true,
    };
    base.rooms.push(room);
    await tracker.refreshSettings();

    // Routine member completion unread and in-flight room unread do not increment badge.
    base.statuses.set("member-b", unread);
    tracker.record({ sessionId: "member-a", kind: "turn" });
    expect(base.shell.counts.at(-1)).toBe(0);

    // Pending approval on a member thread DOES show on badge.
    base.statuses.set("member-b", pending);
    tracker.sync();
    expect(base.shell.lists.at(-1)).toEqual([
      { sessionId: "member-b", title: "Session", waiting: true },
    ]);

    // Clearing approval and recording an error on member-a keeps the error alert on badge.
    base.statuses.set("member-b", unread);
    tracker.record({ sessionId: "member-a", kind: "error" });
    expect(base.shell.lists.at(-1)).toEqual([
      { sessionId: "member-a", title: "Session", waiting: false },
    ]);

    // Once the room finishes running (`running: false`), the settled room counts as 1 unread badge item.
    tracker.markRead(["member-a"]);
    room.running = false;
    tracker.sync();
    expect(base.shell.lists.at(-1)).toEqual([
      { roomId: "team-room", title: "Team", waiting: false },
    ]);

    // Unrelated solo session still counts normally.
    base.statuses.set("solo", unread);
    tracker.sync();
    expect(base.shell.counts.at(-1)).toBe(2);

    // Turning off mute restores member-b completion unread immediately.
    muted = false;
    tracker.sync();
    expect(base.shell.counts.at(-1)).toBe(3);
  });

  it("preserves background failed group member unread and in-flight room failure alerts when muted (#3441)", async () => {
    const base = fixture();
    const groupMembers = new Set(["member-bg", "member-other"]);
    const failedSessions = new Set<string>();
    const failedRooms = new Set<string>();
    const source: ShellBadgeSource = {
      ...base.source,
      isGroupMemberSession: (id) => groupMembers.has(id),
      muteGroupMemberNotifications: () => true,
      isFailedSession: (id) => failedSessions.has(id),
      isFailedRoom: (id) => failedRooms.has(id),
    };
    const tracker = new ShellBadgeTracker(
      {
        getState: async () => base.shell.settings,
        setBadgeCount: async (count, sessions) => {
          base.shell.counts.push(count);
          base.shell.lists.push(sessions);
          return true;
        },
      },
      source,
    );
    base.sessions.set("member-bg", background);
    base.sessions.set("member-other", background);
    base.rooms.push({
      roomId: "team-room",
      title: "Team",
      unread: true,
      updatedAt: 5,
      running: true,
    });
    base.statuses.set("member-bg", unread);
    base.statuses.set("member-other", unread);
    await tracker.refreshSettings();

    // Routine background member completions and running room stay muted.
    expect(base.shell.counts.at(-1)).toBe(0);

    // Background member failure recorded via notification or failed tracker MUST appear on badge.
    failedSessions.add("member-bg");
    tracker.sync();
    expect(base.shell.lists.at(-1)).toEqual([
      { sessionId: "member-bg", title: "Session", waiting: false },
    ]);

    // Clearing failed tracker and recording a live background error notification also keeps it.
    failedSessions.clear();
    tracker.record({ sessionId: "member-bg", kind: "error" });
    expect(base.shell.lists.at(-1)).toEqual([
      { sessionId: "member-bg", title: "Session", waiting: false },
    ]);

    // An in-flight group room error notification surfaces immediately even while room.running=true.
    tracker.markRead(["member-bg"]);
    tracker.record({ roomId: "team-room", kind: "error" });
    expect(base.shell.lists.at(-1)).toEqual([
      { roomId: "team-room", title: "Team", waiting: false },
    ]);

    // Reading the room clears the error alert while other members remain muted.
    tracker.markRoomsRead(["team-room"]);
    expect(base.shell.counts.at(-1)).toBe(0);

    // Failed room via source.isFailedRoom also surfaces while running.
    failedRooms.add("team-room");
    tracker.sync();
    expect(base.shell.lists.at(-1)).toEqual([
      { roomId: "team-room", title: "Team", waiting: false },
    ]);

    // When a background member fails (both tracker and live error notification) and then retries
    // & succeeds (clearing failedSessions), sync() automatically drops the stale error badge.
    failedRooms.clear();
    failedSessions.add("member-bg");
    tracker.record({ sessionId: "member-bg", kind: "error" });
    expect(base.shell.lists.at(-1)).toEqual([
      { sessionId: "member-bg", title: "Session", waiting: false },
    ]);
    failedSessions.clear();
    tracker.sync();
    expect(base.shell.counts.at(-1)).toBe(0);
  });
});
