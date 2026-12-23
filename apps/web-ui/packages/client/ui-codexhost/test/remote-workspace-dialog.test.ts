// @vitest-environment jsdom

import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceSnapshot } from "@deepseek-ai/dsh-api-workspace-controller/client";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import { remotePeersApi } from "../src/client/api.ts";
import { en, type ImportLocaleKey } from "../src/client/locales.ts";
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
