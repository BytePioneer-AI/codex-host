// @vitest-environment jsdom
import { Profiler, act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type {
  SessionListState,
  SessionSummary,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bindSnapshotSelector } from "../../ui-renderer/src/client/bind.ts";
import { INITIAL_GIT_SESSION_STATE } from "../src/client/git/git-initial-state.ts";
import {
  createSessionSummaryIslandController,
  SessionSummaryIslandToggle,
} from "../src/client/summary-island/SessionSummaryIsland.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeSummary(
  id: string,
  options: {
    readonly title?: string;
    readonly running?: boolean;
    readonly updatedAt?: number;
    readonly threadTreeParent?: string | null;
  } = {},
): SessionSummary {
  const sid = SessionId(id);
  return {
    id: sid,
    title: options.title ?? id,
    displayTitle: options.title ?? id,
    cwd: "/repo/app",
    blank: false,
    running: options.running ?? false,
    updatedAt: options.updatedAt ?? 1000,
    retainedBy: {},
    projectionValues: {
      ...(options.threadTreeParent !== undefined
        ? { threadTreeParent: options.threadTreeParent }
        : {}),
      threadReference: { hostId: "local" },
    },
  } as unknown as SessionSummary;
}

describe("SessionSummaryIsland narrow slice isolation", () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it("does not re-render when unrelated sessions change in sessions.list or sessionStatus", () => {
    const activeId = SessionId("active-session");
    const unrelatedId = SessionId("unrelated-session");
    const childId = SessionId("child-subsession");

    const sessionStore = createSnapshotStore({ blank: false, running: false });
    const sessionsStore = createSnapshotStore<SessionListState>({
      ids: [activeId, unrelatedId, childId],
      byId: {
        [activeId]: makeSummary("active-session"),
        [unrelatedId]: makeSummary("unrelated-session"),
        [childId]: makeSummary("child-subsession", {
          threadTreeParent: "active-session",
          running: false,
        }),
      },
      phase: "ready",
      projectionsBySession: {},
    });
    const statusStore = createSnapshotStore<SessionStatusSnapshot>(new Map());
    const rightSidebarExpanded = createSnapshotStore(false);
    const controller = createSessionSummaryIslandController();
    controller.setPaneLayout(activeId, {
      visible: true,
      mode: "gutter",
      width: 300,
      right: 14,
      shiftReserve: 0,
      compact: false,
    });

    const useSession = bindSnapshotSelector(sessionStore);
    const useSessions = bindSnapshotSelector(sessionsStore);
    const useSessionStatus = bindSnapshotSelector(statusStore);

    let renders = 0;
    const t = vi.fn((key: string) => key);
    const gitStore = {
      subscribe: () => () => {},
      getSnapshot: () => INITIAL_GIT_SESSION_STATE,
      getChangeCount: () => 0,
      refreshStatus: async () => undefined,
      refreshStatusThrottled: async () => undefined,
    };

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        createElement(
          Profiler,
          {
            id: "summary-island-toggle",
            onRender: () => {
              renders += 1;
            },
          },
          createElement(SessionSummaryIslandToggle, {
            sessionId: activeId,
            useSession: useSession as never,
            useSessions: useSessions as never,
            useSessionStatus: useSessionStatus as never,
            gitStore: gitStore as never,
            controller,
            rightSidebarExpanded,
            openGitChanges: () => {},
            openSession: () => {},
            t: t as never,
          } as never),
        ),
      );
    });
    const rendersAfterMount = renders;

    // Mutate an unrelated session in BOTH sessionsStore and statusStore -> 0 re-renders!
    act(() => {
      const prev = sessionsStore.getSnapshot();
      sessionsStore.set({
        ...prev,
        byId: {
          ...prev.byId,
          [unrelatedId]: makeSummary("unrelated-session", {
            title: "Unrelated updated",
            running: true,
            updatedAt: 2000,
          }),
        },
      });
      statusStore.set(
        new Map([[unrelatedId, { running: true, completionUnread: false } as never]]),
      );
    });
    expect(renders).toBe(rendersAfterMount);

    // Mutate the active session's own descendant subsession -> DOES re-render and show toggle!
    act(() => {
      statusStore.set(
        new Map([
          [unrelatedId, { running: true, completionUnread: false } as never],
          [childId, { running: true, completionUnread: false } as never],
        ]),
      );
    });
    expect(renders).toBe(rendersAfterMount + 1);
    expect(container.querySelector("button")).not.toBeNull();

    act(() => {
      root.unmount();
    });
  });
});
