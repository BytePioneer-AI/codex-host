// @vitest-environment jsdom

import {
  act,
  createContext,
  createElement,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionReference } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import {
  ConversationPanel,
  type ConversationPanelProps,
  type SplitPanelActions,
} from "../src/client/skeleton/ConversationPanel.tsx";
import { useSplitPaneContext } from "../src/client/split/context.ts";
import type { SplitPaneWorkspaceSnapshot } from "../src/client/split/controller.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const S1 = "session-1" as SessionId;
const S2 = "session-2" as SessionId;

const ProbeSessionContext = createContext<SessionId | undefined>(undefined);

function makeReference(id: SessionId): SessionReference {
  return {
    id,
    ready: Promise.resolve(),
    release: vi.fn(),
  } as unknown as SessionReference;
}

describe("ConversationPanel cross-780px split collapse zero-remount", () => {
  let host: HTMLDivElement;
  let root: Root;
  let currentWidth: number;
  let observers: Array<{ callback: ResizeObserverCallback; targets: Set<Element> }>;

  beforeEach(() => {
    currentWidth = 1000;
    observers = [];

    vi.stubGlobal(
      "ResizeObserver",
      class MockResizeObserver {
        private readonly record: { callback: ResizeObserverCallback; targets: Set<Element> };
        constructor(callback: ResizeObserverCallback) {
          this.record = { callback, targets: new Set() };
          observers.push(this.record);
        }
        observe(target: Element) {
          this.record.targets.add(target);
        }
        unobserve(target: Element) {
          this.record.targets.delete(target);
        }
        disconnect() {
          this.record.targets.clear();
        }
      },
    );

    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1000 });
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get(this: HTMLElement) {
        return this.hasAttribute("data-split-workspace") ? currentWidth : 0;
      },
    });

    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
    document.body.innerHTML = "";
    delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function mountSplitPanel(focusedPaneId: "pane-1" | "pane-2") {
    currentWidth = 1000;
    const ref1 = makeReference(S1);
    const ref2 = makeReference(S2);

    const workspaceStore = createSnapshotStore<SplitPaneWorkspaceSnapshot>({
      focusedPaneId,
      panes: [
        {
          id: "pane-1",
          sessionId: S1,
          weight: 0.5,
          focused: focusedPaneId === "pane-1",
          reference: ref1,
        },
        {
          id: "pane-2",
          sessionId: S2,
          weight: 0.5,
          focused: focusedPaneId === "pane-2",
          reference: ref2,
        },
      ],
    });

    const counters = {
      paneMounts: new Map<SessionId, number>(),
      paneUnmounts: new Map<SessionId, number>(),
      providerMounts: new Map<SessionId, number>(),
      providerUnmounts: new Map<SessionId, number>(),
      mountReferenceCalls: new Map<SessionReference, number>(),
    };

    const bump = <K>(map: Map<K, number>, key: K) => {
      map.set(key, (map.get(key) ?? 0) + 1);
    };

    const splitActions: SplitPanelActions = {
      focusPane: vi.fn(),
      openInSplit: vi.fn(),
      closePane: vi.fn(),
      resizeAdjacent: vi.fn(),
      equalizeWeights: vi.fn(),
      setMaxPanes: vi.fn(),
      mountReference: vi.fn((reference: SessionReference) => {
        bump(counters.mountReferenceCalls, reference);
        return () => {};
      }),
      isReferenceAlive: vi.fn(() => true),
    };

    const SessionProvider = (({
      session,
      children,
    }: {
      session: SessionReference;
      children?: ReactNode;
    }) => {
      const id = (session as unknown as { id: SessionId }).id;
      useEffect(() => {
        bump(counters.providerMounts, id);
        return () => {
          bump(counters.providerUnmounts, id);
        };
      }, [id]);
      return createElement(ProbeSessionContext.Provider, { value: id }, children);
    }) as unknown as ConversationPanelProps["SessionProvider"];

    function ConversationProbe() {
      const sessionId = useContext(ProbeSessionContext)!;
      const split = useSplitPaneContext();
      const [draft, setDraft] = useState("");

      useEffect(() => {
        bump(counters.paneMounts, sessionId);
        return () => {
          bump(counters.paneUnmounts, sessionId);
        };
      }, [sessionId]);

      return createElement(
        "div",
        {
          "data-probe-session": sessionId,
          "data-probe-is-split": String(split.isSplit),
          "data-probe-split-capable": String(split.splitCapable),
          "data-probe-pane-id": split.paneId ?? "",
        },
        createElement("div", { "data-probe-scroll": sessionId }, "transcript"),
        createElement("textarea", {
          "data-probe-input": sessionId,
          value: draft,
          onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) => setDraft(event.target.value),
        }),
      );
    }

    const useSessions = ((selector: (list: { byId: Record<string, never> }) => unknown) =>
      selector({ byId: {} })) as unknown as ConversationPanelProps["useSessions"];
    const useWorkspaces = ((selector: (list: { archivedSessionIds: SessionId[] }) => unknown) =>
      selector({ archivedSessionIds: [] })) as unknown as ConversationPanelProps["useWorkspaces"];
    const useSplitWorkspace = (<T>(selector: (snapshot: SplitPaneWorkspaceSnapshot) => T) =>
      useSyncExternalStore(
        workspaceStore.subscribe,
        () => selector(workspaceStore.getSnapshot()),
        () => selector(workspaceStore.getSnapshot()),
      )) as unknown as ConversationPanelProps["useSplitWorkspace"];
    const renderSlot = (() =>
      createElement(ConversationProbe)) as unknown as ConversationPanelProps["renderSlot"];
    const t = ((key: string) => key) as unknown as ConversationPanelProps["t"];

    act(() => {
      root.render(
        createElement(ConversationPanel, {
          SessionProvider,
          renderSlot,
          useSessions,
          useWorkspaces,
          useSplitWorkspace,
          splitActions,
          t,
        } as unknown as ConversationPanelProps),
      );
    });

    const resizeTo = (width: number) => {
      currentWidth = width;
      const workspaceEl = host.querySelector<HTMLElement>("[data-split-workspace]")!;
      act(() => {
        for (const entry of observers) {
          if (entry.targets.has(workspaceEl)) {
            entry.callback(
              [
                {
                  target: workspaceEl,
                  contentBoxSize: [{ inlineSize: width, blockSize: 800 }],
                } as unknown as ResizeObserverEntry,
              ],
              {} as ResizeObserver,
            );
          }
        }
      });
    };

    return { counters, ref1, ref2, resizeTo };
  }

  function setTextareaValue(textarea: HTMLTextAreaElement, value: string) {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    act(() => {
      setter?.call(textarea, value);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  it.each([
    { focusedPaneId: "pane-2" as const, focusedSession: S2 },
    { focusedPaneId: "pane-1" as const, focusedSession: S1 },
  ])(
    "keeps focused $focusedPaneId DOM instance, draft, and scroll alive across split -> single -> split",
    ({ focusedPaneId, focusedSession }) => {
      const { counters, ref1, ref2, resizeTo } = mountSplitPanel(focusedPaneId);
      const focusedRef = focusedPaneId === "pane-1" ? ref1 : ref2;

      const workspaceEl = host.querySelector<HTMLElement>("[data-split-workspace]")!;
      expect(workspaceEl.getAttribute("data-split-count")).toBe("2");
      expect(host.querySelectorAll('[data-split-pane="true"]')).toHaveLength(2);
      expect(host.querySelector('[data-split-divider="0"]')).not.toBeNull();

      const paneEl = host.querySelector<HTMLElement>(`[data-split-pane-id="${focusedPaneId}"]`)!;
      const probeEl = host.querySelector<HTMLElement>(`[data-probe-session="${focusedSession}"]`)!;
      const inputEl = host.querySelector<HTMLTextAreaElement>(
        `[data-probe-input="${focusedSession}"]`,
      )!;
      const scrollEl = host.querySelector<HTMLElement>(`[data-probe-scroll="${focusedSession}"]`)!;

      expect(probeEl.getAttribute("data-probe-is-split")).toBe("true");
      setTextareaValue(inputEl, "draft across 780px");
      scrollEl.scrollTop = 240;

      expect(counters.paneMounts.get(focusedSession)).toBe(1);
      expect(counters.paneUnmounts.get(focusedSession) ?? 0).toBe(0);
      expect(counters.providerMounts.get(focusedSession)).toBe(1);
      expect(counters.mountReferenceCalls.get(focusedRef)).toBe(1);

      // Fold below 780px: collapses to single focused pane.
      resizeTo(500);

      expect(workspaceEl.getAttribute("data-split-count")).toBe("1");
      expect(host.querySelector('[data-split-pane="true"]')).toBeNull();
      expect(host.querySelector('[data-split-divider="0"]')).toBeNull();

      expect(host.querySelector<HTMLElement>(`[data-split-pane-id="${focusedPaneId}"]`)).toBe(
        paneEl,
      );
      expect(host.querySelector<HTMLElement>(`[data-probe-session="${focusedSession}"]`)).toBe(
        probeEl,
      );
      expect(
        host.querySelector<HTMLTextAreaElement>(`[data-probe-input="${focusedSession}"]`),
      ).toBe(inputEl);
      expect(host.querySelector<HTMLElement>(`[data-probe-scroll="${focusedSession}"]`)).toBe(
        scrollEl,
      );

      expect(probeEl.getAttribute("data-probe-is-split")).toBe("false");
      expect(probeEl.getAttribute("data-probe-split-capable")).toBe("false");
      expect(inputEl.value).toBe("draft across 780px");
      expect(scrollEl.scrollTop).toBe(240);
      expect(counters.paneMounts.get(focusedSession)).toBe(1);
      expect(counters.paneUnmounts.get(focusedSession) ?? 0).toBe(0);
      expect(counters.providerMounts.get(focusedSession)).toBe(1);
      expect(counters.providerUnmounts.get(focusedSession) ?? 0).toBe(0);
      expect(counters.mountReferenceCalls.get(focusedRef)).toBe(1);

      // Unfold back above 780px: restores two-pane split with focused pane intact.
      resizeTo(1000);

      expect(workspaceEl.getAttribute("data-split-count")).toBe("2");
      expect(host.querySelectorAll('[data-split-pane="true"]')).toHaveLength(2);
      expect(host.querySelector('[data-split-divider="0"]')).not.toBeNull();

      expect(host.querySelector<HTMLElement>(`[data-split-pane-id="${focusedPaneId}"]`)).toBe(
        paneEl,
      );
      expect(host.querySelector<HTMLElement>(`[data-probe-session="${focusedSession}"]`)).toBe(
        probeEl,
      );
      expect(
        host.querySelector<HTMLTextAreaElement>(`[data-probe-input="${focusedSession}"]`),
      ).toBe(inputEl);
      expect(host.querySelector<HTMLElement>(`[data-probe-scroll="${focusedSession}"]`)).toBe(
        scrollEl,
      );

      expect(probeEl.getAttribute("data-probe-is-split")).toBe("true");
      expect(probeEl.getAttribute("data-probe-split-capable")).toBe("true");
      expect(inputEl.value).toBe("draft across 780px");
      expect(scrollEl.scrollTop).toBe(240);
      expect(counters.paneMounts.get(focusedSession)).toBe(1);
      expect(counters.paneUnmounts.get(focusedSession) ?? 0).toBe(0);
      expect(counters.providerMounts.get(focusedSession)).toBe(1);
      expect(counters.providerUnmounts.get(focusedSession) ?? 0).toBe(0);
      expect(counters.mountReferenceCalls.get(focusedRef)).toBe(1);
    },
  );
});
