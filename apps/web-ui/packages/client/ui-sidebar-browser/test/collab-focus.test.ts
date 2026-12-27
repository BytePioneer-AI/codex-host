import { describe, expect, it, vi } from "vitest";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type { TabId, TabRecord } from "@deepseek-ai/dsh-client-ui-dockkit";
import type { RightbarFocusPolicy } from "@deepseek-ai/dsh-client-ui-sidebar-right/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  COLLAB_BROWSER_BROWSE_RATIO,
  COLLAB_BROWSER_TAKEOVER_RATIO,
  observeCollabBrowserFocus,
  resolveCollabBrowserFocusPolicy,
} from "../src/client/collab/collab-focus.ts";
import { SidebarBrowserCollabStore } from "../src/client/collab/collab-store.ts";
import { BROWSER_KIND } from "../src/client/definition.tsx";

function makeTab(id: string, kind: string): TabRecord {
  return {
    id: id as TabId,
    kind,
    title: kind,
    contentId: `dsh-page://${kind}/${id}`,
  };
}

describe("collaborative browser focus policy", () => {
  it("resolves browse, takeover, and null focus policies from tab and control state", () => {
    const browserTab = makeTab("t-browser", BROWSER_KIND);
    const guideTab = makeTab("t-guide", "guide");

    expect(
      resolveCollabBrowserFocusPolicy({
        expanded: false,
        activeTab: browserTab,
        activeTabHost: "dock",
        collabTab: true,
        controlMode: "agent_driving",
      }),
    ).toBeNull();

    expect(
      resolveCollabBrowserFocusPolicy({
        expanded: true,
        activeTab: guideTab,
        activeTabHost: "dock",
        collabTab: true,
        controlMode: "agent_driving",
      }),
    ).toBeNull();

    expect(
      resolveCollabBrowserFocusPolicy({
        expanded: true,
        activeTab: browserTab,
        activeTabHost: "float",
        collabTab: true,
        controlMode: "user_control",
      }),
    ).toBeNull();

    expect(
      resolveCollabBrowserFocusPolicy({
        expanded: true,
        activeTab: browserTab,
        collabTab: true,
        controlMode: "agent_driving",
      }),
    ).toBeNull();

    expect(
      resolveCollabBrowserFocusPolicy({
        expanded: true,
        activeTab: browserTab,
        activeTabHost: "dock",
        collabTab: false,
        tabKey: "session-1:t-browser",
        controlMode: "idle",
      }),
    ).toBeNull();

    expect(
      resolveCollabBrowserFocusPolicy({
        expanded: true,
        activeTab: browserTab,
        activeTabHost: "dock",
        collabTab: false,
        attachOnly: true,
        tabKey: "popup:1234",
        controlMode: "idle",
      }),
    ).toBeNull();

    expect(
      resolveCollabBrowserFocusPolicy({
        expanded: true,
        activeTab: browserTab,
        activeTabHost: "dock",
        collabTab: true,
        controlMode: "idle",
      }),
    ).toEqual({
      collapseSidebar: true,
      minWidthRatio: COLLAB_BROWSER_BROWSE_RATIO,
    });

    expect(
      resolveCollabBrowserFocusPolicy({
        expanded: true,
        activeTab: browserTab,
        activeTabHost: "dock",
        tabKey: "collab:session-1:t-browser",
        controlMode: "agent_driving",
      }),
    ).toEqual({
      collapseSidebar: true,
      minWidthRatio: COLLAB_BROWSER_BROWSE_RATIO,
    });

    expect(
      resolveCollabBrowserFocusPolicy({
        expanded: true,
        activeTab: browserTab,
        activeTabHost: "dock",
        collabTab: true,
        controlMode: "user_control",
      }),
    ).toEqual({
      collapseSidebar: true,
      minWidthRatio: COLLAB_BROWSER_TAKEOVER_RATIO,
    });
  });

  it("tracks activation, takeover, handback, tab switch, collapse, session switch, and disposal", () => {
    const sessionA = "session-a" as SessionId;
    const sessionB = "session-b" as SessionId;
    const collabTab = makeTab("t-collab", BROWSER_KIND);
    const regularBrowserTab = makeTab("t-regular", BROWSER_KIND);
    const guideTab = makeTab("t-guide", "guide");
    const tabKey = "collab:session-a:t-collab";

    const mounted = createSnapshotStore<SessionId | undefined>(sessionA);
    const expanded = createSnapshotStore<boolean>(false);
    const activeTab = createSnapshotStore<TabRecord | undefined>(collabTab);
    const activeTabHost = createSnapshotStore<"dock" | "float" | undefined>("dock");
    const collabStore = new SidebarBrowserCollabStore();
    collabStore.bindTab(collabTab.id, sessionA, tabKey);

    const calls: Array<RightbarFocusPolicy | null> = [];
    const setRightbarFocus = vi.fn((policy: RightbarFocusPolicy | null) => {
      calls.push(policy);
    });

    const dispose = observeCollabBrowserFocus({
      mounted,
      expanded,
      activeTab,
      activeTabHost,
      collabStore,
      inspectActiveTab: (sessionId, tabId) => {
        const binding = collabStore.findBindingForTabId(String(sessionId), tabId);
        const summary = collabStore.getSummaryForTab(String(sessionId), tabId, binding?.tabKey);
        return {
          collabTab: summary?.collabTab === true || tabId === collabTab.id,
          ...(binding?.tabKey === undefined ? {} : { tabKey: binding.tabKey }),
          ...(summary?.controlMode === undefined ? {} : { controlMode: summary.controlMode }),
        };
      },
      setRightbarFocus,
    });

    // Collapsed initially -> null.
    expect(calls).toEqual([null]);

    // Expanding on collab browser tab -> browse ratio (0.62).
    expanded.set(true);
    expect(calls.at(-1)).toEqual({
      collapseSidebar: true,
      minWidthRatio: COLLAB_BROWSER_BROWSE_RATIO,
    });

    // Agent driving updates with the same effective policy are deduplicated.
    const countBeforeDriving = calls.length;
    collabStore.reportLocalControlState(tabKey, sessionA, {
      type: "control-state",
      mode: "agent_driving",
      revision: 1,
      collabTab: true,
      threadId: sessionA,
      agentLabel: "Codex",
      actionText: "Clicking button",
      actionSeq: 1,
    });
    expect(calls.length).toBe(countBeforeDriving);

    // User takeover upgrades policy to 0.70.
    collabStore.reportLocalControlState(tabKey, sessionA, {
      type: "control-state",
      mode: "user_control",
      revision: 2,
      collabTab: true,
      reason: "manual_button",
      previousThreadId: sessionA,
      previousAgentLabel: "Codex",
      tookOverAt: Date.now(),
      canHandback: true,
    });
    expect(calls.at(-1)).toEqual({
      collapseSidebar: true,
      minWidthRatio: COLLAB_BROWSER_TAKEOVER_RATIO,
    });

    // User handback returns policy to browse ratio (0.62).
    collabStore.reportLocalControlState(tabKey, sessionA, {
      type: "control-state",
      mode: "idle",
      revision: 3,
      collabTab: true,
      boundThreadId: sessionA,
      boundAgentLabel: "Codex",
      canHandback: false,
    });
    expect(calls.at(-1)).toEqual({
      collapseSidebar: true,
      minWidthRatio: COLLAB_BROWSER_BROWSE_RATIO,
    });

    // Switching to a non-browser tab clears focus immediately.
    activeTab.set(guideTab);
    expect(calls.at(-1)).toBeNull();

    // Switching to a non-collab regular browser tab keeps focus cleared.
    const countBeforeRegular = calls.length;
    activeTab.set(regularBrowserTab);
    expect(calls.length).toBe(countBeforeRegular);

    // Switching back to the collab browser tab re-activates browse focus.
    activeTab.set(collabTab);
    expect(calls.at(-1)).toEqual({
      collapseSidebar: true,
      minWidthRatio: COLLAB_BROWSER_BROWSE_RATIO,
    });

    // Floating the active collab browser tab clears docked focus even with the same TabRecord.
    activeTabHost.set("float");
    expect(calls.at(-1)).toBeNull();

    // Redocking the collab browser tab restores browse focus immediately.
    activeTabHost.set("dock");
    expect(calls.at(-1)).toEqual({
      collapseSidebar: true,
      minWidthRatio: COLLAB_BROWSER_BROWSE_RATIO,
    });

    // Collapsing the right sidebar clears focus immediately.
    expanded.set(false);
    expect(calls.at(-1)).toBeNull();

    // Expanding again and switching sessions to one without a collab tab clears focus.
    expanded.set(true);
    expect(calls.at(-1)).toEqual({
      collapseSidebar: true,
      minWidthRatio: COLLAB_BROWSER_BROWSE_RATIO,
    });
    mounted.set(sessionB);
    activeTab.set(regularBrowserTab);
    expect(calls.at(-1)).toBeNull();

    // Disposing while active always resets focus to null.
    mounted.set(sessionA);
    activeTab.set(collabTab);
    expect(calls.at(-1)).toEqual({
      collapseSidebar: true,
      minWidthRatio: COLLAB_BROWSER_BROWSE_RATIO,
    });
    dispose();
    expect(calls.at(-1)).toBeNull();

    collabStore.dispose();
  });
});
