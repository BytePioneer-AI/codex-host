// @vitest-environment jsdom

import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceSnapshot } from "@deepseek-ai/dsh-api-workspace-controller/client";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import { remotePeersApi } from "../src/client/api.ts";
import { en, zh, type ImportLocaleKey } from "./locale-test-dicts.ts";
import {
  RemoteWorkspaceDialog,
  RemoteWorkspaceDialogController,
} from "../src/client/RemoteWorkspaceDialog.tsx";
import type { RemotePeerSummaryWithSsh } from "../src/client/ssh-peer-contracts.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type DialogProps = ComponentProps<typeof RemoteWorkspaceDialog>;
type PeerList = Awaited<ReturnType<typeof remotePeersApi.list>>;

const HOST_ID = "remote-peer:dev-box";

const t = ((key: ImportLocaleKey) => en[key] ?? key) as DialogProps["t"];

function makePeer(overrides: Partial<RemotePeerSummaryWithSsh> = {}): RemotePeerSummaryWithSsh {
  return {
    peerId: "dev-box",
    hostId: HOST_ID,
    name: "Dev Box",
    origin: "https://dev-box.example.test",
    transportKind: "relay",
    enabled: true,
    state: "connected",
    supportsProjectlessWorkspaces: true,
    ...overrides,
  } as RemotePeerSummaryWithSsh;
}

function peerList(peers: RemotePeerSummaryWithSsh[]): PeerList {
  return { peers } as unknown as PeerList;
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (cause: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
}

function submitButton(): HTMLButtonElement {
  const button = document.body.querySelector<HTMLButtonElement>("[data-create-workspace-submit]");
  if (button === null) throw new Error("submit button not rendered");
  return button;
}

function click(element: Element | null): void {
  if (element === null) throw new Error("element not rendered");
  act(() => {
    (element as HTMLElement).click();
  });
}

describe("RemoteWorkspaceDialog projectless mode", () => {
  let container: HTMLDivElement;
  let root: Root;
  let controller: RemoteWorkspaceDialogController;
  let startRemoteProjectlessSession: ReturnType<typeof vi.fn<(hostId: string) => Promise<void>>>;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    controller = new RemoteWorkspaceDialogController();
    startRemoteProjectlessSession = vi.fn<(hostId: string) => Promise<void>>(async () => {});
    const list = createSnapshotStore<WorkspaceSnapshot>({
      items: [],
    } as unknown as WorkspaceSnapshot);
    const props = {
      controller,
      workspaces: { list } as unknown as DialogProps["workspaces"],
      listLocalDirectory: vi.fn(),
      startRemoteProjectlessSession,
      t,
    } as unknown as DialogProps;
    act(() => {
      root.render(createElement(RemoteWorkspaceDialog, props));
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  /** Reopen from the Peer menu while the dialog still holds the previous peer list. */
  async function reopenWithStalePeers(next: Promise<PeerList>): Promise<void> {
    vi.spyOn(remotePeersApi, "list").mockResolvedValueOnce(peerList([makePeer()]));
    act(() => controller.open(HOST_ID));
    await flushMicrotasks();
    act(() => controller.close());
    vi.spyOn(remotePeersApi, "list").mockReturnValueOnce(next);
    act(() => controller.open(HOST_ID));
    click(document.body.querySelector("[data-create-workspace-projectless]"));
    expect(submitButton().disabled).toBe(false);
  }

  it("drops the no-folder choice when a failed peer list falls back to This computer", async () => {
    const pending = deferred<PeerList>();
    await reopenWithStalePeers(pending.promise);

    pending.reject(new Error("relay unavailable"));
    await flushMicrotasks();

    expect(document.body.textContent).toContain(en["createWorkspace.peersLoadFailed"]);
    expect(document.body.textContent).not.toContain(en["createWorkspace.projectlessSelected"]);
    expect(submitButton().textContent).toBe(en["createWorkspace.submit"]);
    expect(submitButton().disabled).toBe(true);
  });

  it("disables submit when the current peer no longer offers projectless workspaces", async () => {
    const pending = deferred<PeerList>();
    await reopenWithStalePeers(pending.promise);

    pending.resolve(peerList([makePeer({ supportsProjectlessWorkspaces: false })]));
    await flushMicrotasks();

    expect(submitButton().disabled).toBe(true);
    click(submitButton());
    expect(startRemoteProjectlessSession).not.toHaveBeenCalled();
  });

  it("starts a projectless chat on a connected peer that supports it", async () => {
    vi.spyOn(remotePeersApi, "list").mockResolvedValueOnce(peerList([makePeer()]));
    act(() => controller.open(HOST_ID));
    await flushMicrotasks();

    click(document.body.querySelector("[data-create-workspace-projectless]"));
    expect(submitButton().textContent).toBe(en["createWorkspace.submitProjectless"]);
    click(submitButton());
    await flushMicrotasks();

    expect(startRemoteProjectlessSession).toHaveBeenCalledWith(HOST_ID);
    expect(controller.getSnapshot().open).toBe(false);
  });
});

describe("RemoteWorkspaceDialog native folder picker", () => {
  let container: HTMLDivElement;
  let root: Root;
  let controller: RemoteWorkspaceDialogController;
  let listLocalDirectory: ReturnType<typeof vi.fn>;
  let originalShell: unknown;
  let originalHostPaths: unknown;

  function setNativeShellPicker(
    pickDirectory?: (options?: { defaultPath?: string; title?: string }) => Promise<string | null>,
  ): void {
    const win = window as unknown as { __codexhostShell?: unknown };
    if (pickDirectory === undefined) {
      delete win.__codexhostShell;
    } else {
      win.__codexhostShell = { pickDirectory };
    }
  }

  function setNativeHostPaths(folderPath?: (file: File) => Promise<string> | string): void {
    const win = window as unknown as { __DSH_HOST_PATHS__?: unknown };
    if (folderPath === undefined) {
      delete win.__DSH_HOST_PATHS__;
    } else {
      win.__DSH_HOST_PATHS__ = { pathFor: () => "", folderPath };
    }
  }

  function dispatchDragEvent(
    target: Element,
    type: "dragenter" | "dragover" | "dragleave" | "drop",
    dataTransfer: Record<string, unknown>,
  ): void {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: dataTransfer, configurable: true });
    act(() => {
      target.dispatchEvent(event);
    });
  }

  function makeDroppedEntries(
    entries: readonly { readonly name: string; readonly isDirectory: boolean }[],
  ): { readonly dataTransfer: Record<string, unknown>; readonly files: File[] } {
    const files = entries.map((entry) => new File([], entry.name));
    const items = entries.map((entry, index) => ({
      kind: "file",
      getAsFile: () => files[index]!,
      webkitGetAsEntry: () => ({ isDirectory: entry.isDirectory }),
    }));
    return {
      files,
      dataTransfer: {
        types: ["Files"],
        files,
        items,
        dropEffect: "none",
      },
    };
  }

  function renderDialog(): void {
    const list = createSnapshotStore<WorkspaceSnapshot>({
      items: [],
    } as unknown as WorkspaceSnapshot);
    const props = {
      controller,
      workspaces: { list } as unknown as DialogProps["workspaces"],
      listLocalDirectory,
      t,
    } as unknown as DialogProps;
    act(() => {
      root.render(createElement(RemoteWorkspaceDialog, props));
    });
  }

  beforeEach(() => {
    originalShell = (window as unknown as { __codexhostShell?: unknown }).__codexhostShell;
    originalHostPaths = (window as unknown as { __DSH_HOST_PATHS__?: unknown }).__DSH_HOST_PATHS__;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    controller = new RemoteWorkspaceDialogController();
    listLocalDirectory = vi.fn(async (dirPath?: string) => ({
      path: dirPath ?? "/home/demo",
      home: "/home/demo",
      crumbs: [
        { name: "/", path: "/", hidden: false },
        { name: "home", path: "/home", hidden: false },
        { name: "demo", path: "/home/demo", hidden: false },
      ],
      entries: [],
    }));
  });

  afterEach(() => {
    const win = window as unknown as {
      __codexhostShell?: unknown;
      __DSH_HOST_PATHS__?: unknown;
    };
    if (originalShell === undefined) delete win.__codexhostShell;
    else win.__codexhostShell = originalShell;
    if (originalHostPaths === undefined) delete win.__DSH_HOST_PATHS__;
    else win.__DSH_HOST_PATHS__ = originalHostPaths;
    vi.restoreAllMocks();
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("opens the native directory dialog on local host, accepts a chosen folder, and stays quiet on cancel", async () => {
    const pickDirectory = vi
      .fn<(options?: { defaultPath?: string; title?: string }) => Promise<string | null>>()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce("/workspace/demo-app");
    setNativeShellPicker(pickDirectory);
    vi.spyOn(remotePeersApi, "list").mockResolvedValue(peerList([]));
    renderDialog();

    act(() => controller.open());
    await flushMicrotasks();

    // First click cancels silently without error
    click(document.body.querySelector("[data-create-workspace-add-folder]"));
    await flushMicrotasks();
    expect(pickDirectory).toHaveBeenCalledTimes(1);
    expect(listLocalDirectory).not.toHaveBeenCalled();
    expect(document.body.querySelector("[role='alert']")).toBeNull();
    expect(submitButton().disabled).toBe(true);

    // Second click picks a folder and populates the summary row
    click(document.body.querySelector("[data-create-workspace-add-folder]"));
    await flushMicrotasks();
    expect(pickDirectory).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain("/workspace/demo-app");
    expect(submitButton().disabled).toBe(false);
  });

  it("locks host switching and manual controls during native pick and discards stale results after close", async () => {
    const pendingPick = deferred<string | null>();
    const pickDirectory = vi.fn(() => pendingPick.promise);
    setNativeShellPicker(pickDirectory);
    vi.spyOn(remotePeersApi, "list").mockResolvedValue(peerList([makePeer()]));
    renderDialog();

    act(() => controller.open());
    await flushMicrotasks();

    click(document.body.querySelector("[data-create-workspace-add-folder]"));
    await flushMicrotasks();

    const hostTrigger = document.body.querySelector<HTMLButtonElement>(
      "[data-create-workspace-host-trigger]",
    );
    const manualBtn = document.body.querySelector<HTMLButtonElement>(
      "[data-create-workspace-manual-browse]",
    );
    expect(hostTrigger?.disabled).toBe(true);
    expect(manualBtn?.disabled).toBe(true);
    expect(submitButton().disabled).toBe(true);

    // Closing and reopening on a remote peer before the native dialog resolves must drop the stale path
    act(() => controller.close());
    act(() => controller.open(HOST_ID));
    await flushMicrotasks();

    pendingPick.resolve("/workspace/stale-local-folder");
    await flushMicrotasks();

    expect(document.body.textContent).not.toContain("/workspace/stale-local-folder");
    expect(document.body.querySelector("[data-workspace-folder-row]")).toBeNull();
  });

  it("supports switching between manual inline browser and system dialog on local host", async () => {
    const pickDirectory = vi.fn(async () => "/workspace/from-system-dialog");
    setNativeShellPicker(pickDirectory);
    vi.spyOn(remotePeersApi, "list").mockResolvedValue(peerList([]));
    renderDialog();

    act(() => controller.open());
    await flushMicrotasks();

    // Switch to manual inline browser
    click(document.body.querySelector("[data-create-workspace-manual-browse]"));
    await flushMicrotasks();
    expect(listLocalDirectory).toHaveBeenCalledTimes(1);

    // Switch back to system dialog from inside inline browsing state
    click(document.body.querySelector("[data-create-workspace-native-picker]"));
    await flushMicrotasks();
    expect(pickDirectory).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain("/workspace/from-system-dialog");
  });

  it("keeps inline browser for Remote Peer targets and plain browsers without desktop bridge", async () => {
    const pickDirectory = vi.fn(async () => "/workspace/should-not-be-called");
    setNativeShellPicker(pickDirectory);
    vi.spyOn(remotePeersApi, "list").mockResolvedValue(peerList([makePeer()]));
    vi.spyOn(remotePeersApi, "listDirs").mockResolvedValue({
      path: "/srv/remote",
      parent: "/srv",
      entries: [],
    });
    renderDialog();

    // Remote Peer host ignores native local picker and opens inline remote browser
    act(() => controller.open(HOST_ID));
    await flushMicrotasks();
    expect(document.body.querySelector("[data-create-workspace-manual-browse]")).toBeNull();
    click(document.body.querySelector("[data-create-workspace-add-folder]"));
    await flushMicrotasks();
    expect(pickDirectory).not.toHaveBeenCalled();
    expect(remotePeersApi.listDirs).toHaveBeenCalledTimes(1);

    // Plain browser (no desktop shell bridge) opens inline local browser directly
    act(() => controller.close());
    setNativeShellPicker(undefined);
    act(() => controller.open());
    await flushMicrotasks();
    expect(document.body.querySelector("[data-create-workspace-manual-browse]")).toBeNull();
    click(document.body.querySelector("[data-create-workspace-add-folder]"));
    await flushMicrotasks();
    expect(listLocalDirectory).toHaveBeenCalledTimes(1);
  });

  it("renders the dashed hairline dropzone with concise drop hint only when __DSH_HOST_PATHS__.folderPath is available", async () => {
    const pendingPick = deferred<string | null>();
    const pickDirectory = vi.fn(() => pendingPick.promise);
    setNativeShellPicker(pickDirectory);
    setNativeHostPaths(undefined);
    vi.spyOn(remotePeersApi, "list").mockResolvedValue(peerList([]));
    renderDialog();

    act(() => controller.open());
    await flushMicrotasks();

    const dropzoneWithoutDrop =
      document.body.querySelector<HTMLButtonElement>("[data-native-dropzone]");
    expect(dropzoneWithoutDrop).not.toBeNull();
    expect(dropzoneWithoutDrop?.tagName).toBe("BUTTON");
    expect(dropzoneWithoutDrop?.querySelector("[data-native-drop-hint]")).toBeNull();

    // Reopen with __DSH_HOST_PATHS__.folderPath enabled: shows only concise drop hint, no verbose system-window jargon
    act(() => controller.close());
    setNativeHostPaths(async () => "/workspace/dropped");
    act(() => controller.open());
    await flushMicrotasks();

    const dropzone = document.body.querySelector<HTMLButtonElement>("[data-native-dropzone]");
    const hint = dropzone?.querySelector("[data-native-drop-hint]");
    expect(hint?.textContent).toBe("Or drop a folder here");
    expect(zh["createWorkspace.dropFolderHint"]).toBe("支持拖入文件夹");
    expect(zh["createWorkspace.dropFolderHint"]).not.toContain("系统原生窗口");
    expect(dropzone?.textContent).not.toMatch(/system dialog|native window/i);

    // While waiting for the native dialog, StateDot replaces the folder icon and locks clicks
    click(dropzone);
    await flushMicrotasks();
    expect(dropzone?.disabled).toBe(true);
    expect(dropzone?.getAttribute("data-picking")).toBe("true");
    expect(dropzone?.querySelector("[data-state='ongoing']")).not.toBeNull();
    expect(dropzone?.textContent).toContain(en["createWorkspace.choosingFolder"]);

    pendingPick.resolve(null);
    await flushMicrotasks();
    expect(dropzone?.disabled).toBe(false);
    expect(dropzone?.querySelector("[data-state='ongoing']")).toBeNull();
  });

  it("handles folder drag hover depth without flicker, drops via __DSH_HOST_PATHS__.folderPath, deduplicates, and ignores regular files", async () => {
    const pickDirectory = vi.fn(async () => null);
    const folderPath = vi.fn(async (file: File) => {
      if (file.name === "alpha") return "/workspace/alpha";
      if (file.name === "beta") return "/workspace/beta";
      if (file.name === "unreadable") return "";
      return `/workspace/${file.name}`;
    });
    setNativeShellPicker(pickDirectory);
    setNativeHostPaths(folderPath);
    vi.spyOn(remotePeersApi, "list").mockResolvedValue(peerList([]));
    renderDialog();

    act(() => controller.open());
    await flushMicrotasks();

    const dropzone = document.body.querySelector<HTMLButtonElement>("[data-native-dropzone]");
    expect(dropzone).not.toBeNull();
    const badgeChild = dropzone!.querySelector("span")!;

    // Drag enter on card + nested child enter/leave keeps drag-active stable until outer leave
    const hoverPayload = { types: ["Files"], items: [], files: [], dropEffect: "none" };
    dispatchDragEvent(dropzone!, "dragenter", hoverPayload);
    expect(dropzone!.getAttribute("data-drag-active")).toBe("true");
    expect(dropzone!.textContent).toContain(en["createWorkspace.dropFolderActive"]);
    dispatchDragEvent(badgeChild, "dragenter", hoverPayload);
    dispatchDragEvent(badgeChild, "dragleave", hoverPayload);
    expect(dropzone!.getAttribute("data-drag-active")).toBe("true");
    dispatchDragEvent(dropzone!, "dragleave", hoverPayload);
    expect(dropzone!.getAttribute("data-drag-active")).toBeNull();

    // Dropping a regular file only (isDirectory: false) is ignored with a friendly notice
    const regularFileDrop = makeDroppedEntries([{ name: "README.md", isDirectory: false }]);
    dispatchDragEvent(dropzone!, "drop", regularFileDrop.dataTransfer);
    await flushMicrotasks();
    expect(folderPath).not.toHaveBeenCalled();
    expect(document.body.querySelector("[data-workspace-folder-row]")).toBeNull();
    expect(document.body.querySelector("[role='alert']")?.textContent).toBe(
      en["createWorkspace.dropFolderOnly"],
    );

    // Dropping an unreadable folder (empty path) does not crash or add an empty entry
    const emptyPathDrop = makeDroppedEntries([{ name: "unreadable", isDirectory: true }]);
    dispatchDragEvent(dropzone!, "drop", emptyPathDrop.dataTransfer);
    await flushMicrotasks();
    expect(folderPath).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector("[data-workspace-folder-row]")).toBeNull();
    expect(document.body.querySelector("[role='alert']")?.textContent).toBe(
      en["createWorkspace.dropFolderUnavailable"],
    );

    // Dropping a directory + regular file adds only the directory and enables submit
    const mixedDrop = makeDroppedEntries([
      { name: "alpha", isDirectory: true },
      { name: "notes.txt", isDirectory: false },
    ]);
    dispatchDragEvent(dropzone!, "drop", mixedDrop.dataTransfer);
    await flushMicrotasks();
    expect(folderPath).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain("/workspace/alpha");
    expect(document.body.querySelectorAll("[data-workspace-folder-row]").length).toBe(1);
    expect(submitButton().disabled).toBe(false);

    // Dropping the same folder again on the selected list reports duplicate without adding twice
    const addMoreBtn = document.body.querySelector<HTMLButtonElement>(
      "[data-create-workspace-add-folder]",
    )!;
    const duplicateDrop = makeDroppedEntries([{ name: "alpha", isDirectory: true }]);
    dispatchDragEvent(addMoreBtn, "drop", duplicateDrop.dataTransfer);
    await flushMicrotasks();
    expect(document.body.querySelectorAll("[data-workspace-folder-row]").length).toBe(1);
    expect(document.body.querySelector("[role='alert']")?.textContent).toBe(
      en["createWorkspace.duplicateFolder"],
    );

    // Dropping a second unique folder appends it to multi-root list
    const secondDrop = makeDroppedEntries([{ name: "beta", isDirectory: true }]);
    dispatchDragEvent(addMoreBtn, "drop", secondDrop.dataTransfer);
    await flushMicrotasks();
    expect(document.body.querySelectorAll("[data-workspace-folder-row]").length).toBe(2);
    expect(document.body.textContent).toContain("/workspace/beta");
  });

  it("discards stale async folderPath drop resolutions after dialog close or host switch", async () => {
    const pendingDrop = deferred<string>();
    setNativeShellPicker(vi.fn(async () => null));
    setNativeHostPaths(vi.fn(() => pendingDrop.promise));
    vi.spyOn(remotePeersApi, "list").mockResolvedValue(peerList([makePeer()]));
    renderDialog();

    act(() => controller.open());
    await flushMicrotasks();

    const dropzone = document.body.querySelector<HTMLButtonElement>("[data-native-dropzone]")!;
    const dropPayload = makeDroppedEntries([{ name: "slow-folder", isDirectory: true }]);
    dispatchDragEvent(dropzone, "drop", dropPayload.dataTransfer);

    act(() => controller.close());
    act(() => controller.open(HOST_ID));
    await flushMicrotasks();

    pendingDrop.resolve("/workspace/stale-dropped-folder");
    await flushMicrotasks();

    expect(document.body.textContent).not.toContain("/workspace/stale-dropped-folder");
    expect(document.body.querySelector("[data-workspace-folder-row]")).toBeNull();
  });
});
