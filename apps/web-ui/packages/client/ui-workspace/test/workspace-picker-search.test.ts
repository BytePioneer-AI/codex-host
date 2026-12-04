// @vitest-environment jsdom

import { act, createElement, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import type {
  WorkspaceId,
  WorkspaceSnapshot,
  WorkspaceView,
} from "@deepseek-ai/dsh-api-workspace-controller/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { filterWorkspaceRows, WorkspacePickFlow } from "../src/client/WorkspacePicker.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const rows = [
  { id: "ws-1" as WorkspaceId, title: "codex-host", path: "/Users/dev/Code/codex-host" },
  { id: "ws-2" as WorkspaceId, title: "docs", path: "/Users/dev/Notes/codex-docs" },
  { id: "ws-3" as WorkspaceId, title: "alpha-beta", path: "/Users/dev/Work/alpha-beta" },
];

describe("filterWorkspaceRows", () => {
  it("returns all rows in original order for blank queries", () => {
    expect(filterWorkspaceRows(rows, "")).toEqual(rows);
    expect(filterWorkspaceRows(rows, "   ")).toEqual(rows);
  });

  it("ranks prefix matches ahead of title substring, path substring, and fuzzy subsequence", () => {
    const result = filterWorkspaceRows(rows, "codex");
    expect(result.map((row) => row.id)).toEqual(["ws-1", "ws-2"]);

    // Fuzzy subsequence match on title ("ab" -> "alpha-beta").
    const fuzzy = filterWorkspaceRows(rows, "ab");
    expect(fuzzy.map((row) => row.id)).toEqual(["ws-3"]);

    // Substring match on path ("/notes/").
    const byPath = filterWorkspaceRows(rows, "/notes/");
    expect(byPath.map((row) => row.id)).toEqual(["ws-2"]);
  });

  it("returns empty array when no workspace matches", () => {
    expect(filterWorkspaceRows(rows, "nonexistent-xyz")).toEqual([]);
  });
});

describe("WorkspacePickFlow search focus return", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
  });

  it("returns focus to anchorRef when closing the searchable picker via Escape or Shift+Tab", () => {
    const snapshot: WorkspaceSnapshot = {
      phase: "ready",
      canStartProjectless: false,
      items: [
        {
          workspaceId: "ws-1" as WorkspaceId,
          title: "codex-host",
          path: "/Users/dev/Code/codex-host",
        } as WorkspaceView,
        {
          workspaceId: "ws-2" as WorkspaceId,
          title: "docs",
          path: "/Users/dev/Notes/codex-docs",
        } as WorkspaceView,
      ],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    } as unknown as WorkspaceSnapshot;

    function Harness() {
      const anchorRef = useRef<HTMLButtonElement>(null);
      const [open, setOpen] = useState(false);
      return createElement(
        "div",
        null,
        createElement(
          "button",
          {
            ref: anchorRef,
            type: "button",
            id: "ws-trigger",
            onClick: () => setOpen(true),
          },
          "Choose workspace",
        ),
        createElement(WorkspacePickFlow, {
          t: ((key: string) => key) as Parameters<typeof WorkspacePickFlow>[0]["t"],
          open,
          anchorRef,
          useWorkspaces: (selector) => selector(snapshot),
          createWorkspace: async () => snapshot.items[0]!,
          useDirectoryFlow: (selector) => selector(true),
          renderDirectoryFlow: () => null,
          onPick: () => {},
          onClose: () => setOpen(false),
        }),
      );
    }

    act(() => {
      root.render(createElement(Harness));
    });

    const trigger = document.getElementById("ws-trigger") as HTMLButtonElement;
    trigger.getBoundingClientRect = () =>
      ({
        left: 20,
        top: 20,
        right: 160,
        bottom: 52,
        width: 140,
        height: 32,
        x: 20,
        y: 20,
        toJSON: () => ({}),
      }) as DOMRect;

    // Open picker; searchable Menu focuses the searchbox.
    act(() => {
      trigger.focus();
      trigger.click();
    });
    const searchInput = document.querySelector<HTMLInputElement>('input[role="searchbox"]');
    expect(searchInput).not.toBeNull();
    expect(document.activeElement).toBe(searchInput);

    // Pressing Escape closes the picker and returns focus to the external anchorRef trigger.
    act(() => {
      searchInput!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(document.querySelector('input[role="searchbox"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // Re-open and verify Shift+Tab also closes and returns focus to anchorRef.
    act(() => {
      trigger.click();
    });
    const reopenedInput = document.querySelector<HTMLInputElement>('input[role="searchbox"]');
    expect(reopenedInput).not.toBeNull();
    act(() => {
      reopenedInput!.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Tab",
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(document.querySelector('input[role="searchbox"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});
