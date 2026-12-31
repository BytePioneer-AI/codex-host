// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceId } from "@deepseek-ai/dsh-api-workspace-controller/types";
import { ProjectRowItem } from "../src/client/rows/Rows.tsx";
import type { WorkspaceBrowserProps } from "../src/client/contract/slots.ts";
import type { GroupNode } from "../src/client/tree.ts";
import {
  canOpenWorkspaceLocalFolder,
  resolveOpenLocalFolderFailureReason,
  resolveOpenLocalFolderLabelKey,
} from "../src/client/rows/workspace-open-folder.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const wid = (id: string) => id as WorkspaceId;

const mockT = ((key: string, params?: Record<string, string | number>) => {
  const dict: Record<string, string> = {
    "actions.newSession": "New session",
    "actions.newSession.aria": `New session in ${params?.name ?? ""}`,
    "actions.workspace.aria": `Workspace actions for ${params?.name ?? ""}`,
    "delete.workspace": "Remove workspace",
    "group.remoteOtherSessions": "Uncategorized",
    "group.ungrouped": "Recent",
    "menu.copyWorkingDirectory": "Copy working directory",
    "menu.openInExplorer": "Open in Explorer",
    "menu.openInFinder": "Open in Finder",
    "menu.openLocalFolder": "Open folder",
    "menu.pinWorkspace": "Pin workspace",
    "menu.unpinWorkspace": "Unpin workspace",
    "menu.workspaceSettings": "Workspace settings",
    "workspaceSettings.folderCount": `${params?.n ?? 0} folders`,
    "workspaceSettings.primary": "Primary",
  };
  return dict[key] ?? key;
}) as unknown as WorkspaceBrowserProps["t"];

function makeGroup(overrides: Partial<GroupNode> = {}): GroupNode {
  return {
    key: "ws-local",
    workspaceId: wid("ws-local"),
    label: "Demo Project",
    cwd: "/Users/dev/demo",
    expanded: false,
    sessions: [],
    hasArchivedOnly: false,
    activity: { running: 0, pendingInteraction: 0, completed: 0 },
    ...overrides,
  };
}

describe("workspace open-local-folder helpers", () => {
  it("picks OS-native file manager labels", () => {
    expect(resolveOpenLocalFolderLabelKey({ documentPlatform: "darwin" })).toBe(
      "menu.openInFinder",
    );
    expect(resolveOpenLocalFolderLabelKey({ documentPlatform: "win32" })).toBe(
      "menu.openInExplorer",
    );
    expect(resolveOpenLocalFolderLabelKey({ hasWindowsTitlebar: true })).toBe(
      "menu.openInExplorer",
    );
    expect(
      resolveOpenLocalFolderLabelKey({
        documentPlatform: null,
        navigatorPlatform: "Linux x86_64",
        userAgent: "Mozilla/5.0 (X11; Linux x86_64)",
      }),
    ).toBe("menu.openLocalFolder");
  });

  it("gates visibility strictly to local workspaces on direct loopback connections", () => {
    const base = {
      isRemoteWorkspace: false,
      hasWorkspaceId: true,
      folderPaths: ["/Users/dev/demo"],
      isLoopbackHost: true,
      isRelayV2: false,
      hasHandler: true,
    };
    expect(canOpenWorkspaceLocalFolder(base)).toBe(true);
    expect(canOpenWorkspaceLocalFolder({ ...base, isRemoteWorkspace: true })).toBe(false);
    expect(canOpenWorkspaceLocalFolder({ ...base, isLoopbackHost: false })).toBe(false);
    expect(canOpenWorkspaceLocalFolder({ ...base, isRelayV2: true })).toBe(false);
    expect(canOpenWorkspaceLocalFolder({ ...base, folderPaths: [] })).toBe(false);
    expect(canOpenWorkspaceLocalFolder({ ...base, hasWorkspaceId: false })).toBe(false);
    expect(canOpenWorkspaceLocalFolder({ ...base, hasHandler: false })).toBe(false);
  });
  it("maps directory-open errors to localized failure reasons", () => {
    expect(
      resolveOpenLocalFolderFailureReason({ rpcError: { code: "workspace/invalid-path" } }),
    ).toBe("missing");
    expect(
      resolveOpenLocalFolderFailureReason({ rpcError: { code: "workspace/open-unavailable" } }),
    ).toBe("unavailable");
    expect(resolveOpenLocalFolderFailureReason({ code: "session/open-unavailable" })).toBe(
      "unavailable",
    );
    expect(
      resolveOpenLocalFolderFailureReason(
        new Error("The workspace folder does not exist or is not a directory."),
      ),
    ).toBe("missing");
    expect(resolveOpenLocalFolderFailureReason(new Error("spawn ENOENT"))).toBe("failed");
    expect(resolveOpenLocalFolderFailureReason("unexpected")).toBe("failed");
  });
});

describe("ProjectRowItem local folder menu", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    document.documentElement.setAttribute("data-platform", "darwin");
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
    document.documentElement.removeAttribute("data-platform");
    vi.restoreAllMocks();
  });

  async function openWorkspaceMenu(): Promise<HTMLElement[]> {
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]');
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger!.click();
    });
    return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  }

  it("shows Open in Finder for a single-root local workspace and triggers openWorkingDirectory", async () => {
    const openWorkingDirectory = vi.fn();
    await act(async () => {
      root.render(
        createElement(ProjectRowItem, {
          group: makeGroup(),
          currentLocation: false,
          onToggle: () => {},
          onCreate: () => {},
          copyWorkingDirectory: () => {},
          openWorkingDirectory,
          actions: { delete: () => {} },
          t: mockT,
        }),
      );
    });

    const items = await openWorkspaceMenu();
    const openItem = items.find((el) => el.textContent?.includes("Open in Finder"));
    expect(openItem).toBeDefined();
    await act(async () => {
      openItem!.click();
    });
    expect(openWorkingDirectory).toHaveBeenCalledTimes(1);
    expect(openWorkingDirectory).toHaveBeenCalledWith("/Users/dev/demo");
  });

  it("exposes a multi-root submenu and opens the selected root folder", async () => {
    const openWorkingDirectory = vi.fn();
    await act(async () => {
      root.render(
        createElement(ProjectRowItem, {
          group: makeGroup({
            cwd: "/Users/dev/app",
            rootPaths: ["/Users/dev/app", "/Users/dev/shared-lib"],
          }),
          currentLocation: false,
          onToggle: () => {},
          onCreate: () => {},
          copyWorkingDirectory: () => {},
          openWorkingDirectory,
          actions: { delete: () => {} },
          t: mockT,
        }),
      );
    });

    const items = await openWorkspaceMenu();
    const openParent = items.find((el) => el.textContent?.includes("Open in Finder"));
    expect(openParent).toBeDefined();
    expect(openParent!.getAttribute("aria-haspopup")).toBe("menu");

    await act(async () => {
      openParent!.click();
    });

    const subItems = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    const secondary = subItems.find((el) => el.textContent?.includes("shared-lib"));
    expect(secondary).toBeDefined();
    await act(async () => {
      secondary!.click();
    });
    expect(openWorkingDirectory).toHaveBeenCalledTimes(1);
    expect(openWorkingDirectory).toHaveBeenCalledWith("/Users/dev/shared-lib");
  });

  it("hides the open-local-folder action for remote workspaces", async () => {
    const openWorkingDirectory = vi.fn();
    await act(async () => {
      root.render(
        createElement(ProjectRowItem, {
          group: makeGroup({
            workspaceId: wid("remote-workspace:peer:1"),
            remote: { hostId: "peer", displayName: "Office Mac", state: "connected" },
          }),
          currentLocation: false,
          onToggle: () => {},
          onCreate: () => {},
          copyWorkingDirectory: () => {},
          openWorkingDirectory,
          pin: { pinned: false, toggle: () => {} },
          t: mockT,
        }),
      );
    });

    const remoteItems = await openWorkspaceMenu();
    expect(remoteItems.some((el) => el.textContent?.includes("Open in Finder"))).toBe(false);
    expect(remoteItems.some((el) => el.textContent?.includes("Copy working directory"))).toBe(true);
  });

  it("hides the open-local-folder action when open capability is unavailable", async () => {
    await act(async () => {
      root.render(
        createElement(ProjectRowItem, {
          group: makeGroup(),
          currentLocation: false,
          onToggle: () => {},
          onCreate: () => {},
          copyWorkingDirectory: () => {},
          openWorkingDirectory: undefined,
          actions: { delete: () => {} },
          t: mockT,
        }),
      );
    });

    const localNoCapItems = await openWorkspaceMenu();
    expect(localNoCapItems.some((el) => el.textContent?.includes("Open in Finder"))).toBe(false);
    expect(localNoCapItems.some((el) => el.textContent?.includes("Copy working directory"))).toBe(
      true,
    );
  });
});
