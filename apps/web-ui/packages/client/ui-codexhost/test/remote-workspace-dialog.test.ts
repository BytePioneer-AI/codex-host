// @vitest-environment jsdom

import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceSnapshot } from "@deepseek-ai/dsh-api-workspace-controller/client";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import { remotePeersApi } from "../src/client/api.ts";
import { en, type ImportLocaleKey } from "./locale-test-dicts.ts";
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
    const win = window as unknown as { __codexhostShell?: unknown };
    if (originalShell === undefined) delete win.__codexhostShell;
    else win.__codexhostShell = originalShell;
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
});
