// @vitest-environment jsdom

import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Context as ClientContext } from "@deepseek-ai/cordis";
import { canPickNativeDirectory, pickNativeDirectory } from "@deepseek-ai/dsh-client-store";
import { projectlessWorkspaceApi } from "../src/client/api.ts";
import { GitAddRepoModal } from "../src/client/git/GitAddRepoModal.tsx";
import type { LazyGitBodyInjected } from "../src/client/git/LazyGitBody.tsx";
import { registerGitSidebar } from "../src/client/git/register-git-sidebar.ts";
import type { GitStoreHandle } from "../src/client/git/git-store-loader.ts";
import { ProjectlessWorkspaceRow } from "../src/client/ProjectlessWorkspaceRow.tsx";
import { en, type ImportLocaleKey } from "./locale-test-dicts.ts";
import gitEn from "../src/client/git/locales/en.json" with { type: "json" };

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type ProjectlessProps = ComponentProps<typeof ProjectlessWorkspaceRow>;
type GitModalProps = ComponentProps<typeof GitAddRepoModal>;

const importT = ((key: ImportLocaleKey) => en[key] ?? key) as ProjectlessProps["t"];
const gitT = ((key: keyof typeof gitEn) => gitEn[key] ?? key) as GitModalProps["t"];

function deferred<T>() {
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
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
}

function click(element: Element | null): void {
  if (element === null) throw new Error("element not rendered");
  act(() => {
    (element as HTMLElement).click();
  });
}

function setShellBridge(
  pickDirectory?: (options?: { defaultPath?: string; title?: string }) => Promise<string | null>,
): void {
  const win = window as unknown as { __codexhostShell?: unknown };
  if (pickDirectory === undefined) delete win.__codexhostShell;
  else win.__codexhostShell = { pickDirectory };
}

describe("native directory picker helper", () => {
  afterEach(() => {
    setShellBridge(undefined);
  });

  it("detects and invokes window.__codexhostShell.pickDirectory safely", async () => {
    expect(canPickNativeDirectory()).toBe(false);
    expect(await pickNativeDirectory()).toBeNull();

    const pickDirectory = vi.fn(async () => "  /workspace/demo  ");
    setShellBridge(pickDirectory);
    expect(canPickNativeDirectory()).toBe(true);
    expect(await pickNativeDirectory({ defaultPath: "  /workspace  ", title: "  Choose  " })).toBe(
      "/workspace/demo",
    );
    expect(pickDirectory).toHaveBeenCalledWith({
      defaultPath: "/workspace",
      title: "Choose",
    });
  });
});

describe("ProjectlessWorkspaceRow native folder picker", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    setShellBridge(undefined);
    vi.restoreAllMocks();
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("uses system dialog first when desktop bridge is present, handles cancel quietly, and keeps manual browse fallback", async () => {
    const pickDirectory = vi
      .fn<(options?: { defaultPath?: string; title?: string }) => Promise<string | null>>()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce("/workspace/default-sessions");
    setShellBridge(pickDirectory);

    vi.spyOn(projectlessWorkspaceApi, "get").mockResolvedValue({
      root: null,
      defaultRoot: "/home/demo/.codexhost/sessions",
    });
    const setSpy = vi.spyOn(projectlessWorkspaceApi, "set").mockResolvedValue({
      root: "/workspace/default-sessions",
      defaultRoot: "/home/demo/.codexhost/sessions",
    });
    const listDirs = vi.fn(async () => ({
      path: "/home/demo",
      parent: "/home",
      entries: [],
    }));

    act(() => {
      root.render(
        createElement(ProjectlessWorkspaceRow, {
          listDirs,
          createDir: vi.fn(async () => "/home/demo/new"),
          t: importT,
        } as unknown as ProjectlessProps),
      );
    });
    await flushMicrotasks();

    // Cancel returns null quietly without calling save or showing alert
    click(container.querySelector("[data-projectless-workspace-choose]"));
    await flushMicrotasks();
    expect(pickDirectory).toHaveBeenCalledTimes(1);
    expect(setSpy).not.toHaveBeenCalled();
    expect(container.querySelector("[role='alert']")).toBeNull();

    // Selecting a directory persists immediately
    click(container.querySelector("[data-projectless-workspace-choose]"));
    await flushMicrotasks();
    expect(setSpy).toHaveBeenCalledWith("/workspace/default-sessions", expect.any(AbortSignal));
    expect(container.textContent).toContain("/workspace/default-sessions");

    // Manual inline browser fallback remains accessible
    click(container.querySelector("[data-projectless-workspace-manual-browse]"));
    await flushMicrotasks();
    expect(listDirs).toHaveBeenCalledTimes(1);
  });

  it("opens inline browser directly in plain browsers without desktop bridge", async () => {
    setShellBridge(undefined);
    vi.spyOn(projectlessWorkspaceApi, "get").mockResolvedValue({
      root: null,
      defaultRoot: "/home/demo/.codexhost/sessions",
    });
    const listDirs = vi.fn(async () => ({
      path: "/home/demo",
      parent: "/home",
      entries: [],
    }));

    act(() => {
      root.render(
        createElement(ProjectlessWorkspaceRow, {
          listDirs,
          createDir: vi.fn(async () => "/home/demo/new"),
          t: importT,
        } as unknown as ProjectlessProps),
      );
    });
    await flushMicrotasks();

    expect(container.querySelector("[data-projectless-workspace-manual-browse]")).toBeNull();
    click(container.querySelector("[data-projectless-workspace-choose]"));
    await flushMicrotasks();
    expect(listDirs).toHaveBeenCalledTimes(1);
  });
});

describe("GitAddRepoModal & registerGitSidebar native picker", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    setShellBridge(undefined);
    vi.restoreAllMocks();
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("lights up canPickNativeDirectory in registerGitSidebar only when desktop bridge is present", async () => {
    let capturedInject: LazyGitBodyInjected | undefined;
    const noop = () => {};
    const ctx = {
      locale: {
        bind: () => (key: string) => key,
        registerLazy: () => noop,
        getLocale: () => ({ active: "en" }),
      },
      effect: (run: () => unknown) => run(),
      inject: () => {},
      sidebarRightTabs: { register: () => noop },
      get: () => undefined,
      slots: {
        inject: (_name: string, callback: () => unknown) => callback(),
        register: (spec: { name: string; inject?: () => unknown }) => {
          if (spec.name === "sidebar.right.pane.tab" && spec.inject) {
            capturedInject = spec.inject() as LazyGitBodyInjected;
          }
          return noop;
        },
      },
    } as unknown as ClientContext;

    registerGitSidebar(ctx, {} as GitStoreHandle);
    expect(capturedInject).toBeDefined();
    expect(capturedInject!.canPickNativeDirectory?.()).toBe(false);

    const pickDirectory = vi.fn(async () => "/workspace/git-repo");
    setShellBridge(pickDirectory);
    expect(capturedInject!.canPickNativeDirectory?.()).toBe(true);
    expect(await capturedInject!.pickDirectory?.({ defaultPath: "/workspace" })).toBe(
      "/workspace/git-repo",
    );
    expect(pickDirectory).toHaveBeenCalledWith({
      defaultPath: "/workspace",
      title: "repos.addModalTitle",
    });
  });

  it("fills path input from native picker, ignores cancel, discards stale result on close, and hides button when unavailable", async () => {
    const pending = deferred<string | null>();
    const pickDirectory = vi
      .fn<(options?: { defaultPath?: string }) => Promise<string | null>>()
      .mockResolvedValueOnce("/workspace/picked-repo")
      .mockResolvedValueOnce(null)
      .mockReturnValueOnce(pending.promise);
    const listDirectory = vi.fn(async (targetPath?: string) => ({
      path: targetPath ?? "/workspace",
      crumbs: [{ name: "workspace", path: "/workspace", hidden: false }],
      entries: [],
    }));
    const onAdd = vi.fn(async () => ({ ok: true as const }));
    const onClose = vi.fn();

    const renderModal = (open: boolean, canPickNative: boolean) => {
      act(() => {
        root.render(
          createElement(GitAddRepoModal, {
            open,
            workspaceRoot: "/workspace",
            canBrowse: true,
            canPickNative,
            listDirectory,
            pickDirectory,
            t: gitT,
            onAdd,
            onClose,
          }),
        );
      });
    };

    // Browser mode: native button hidden
    renderModal(true, false);
    await flushMicrotasks();
    expect(document.body.querySelector("[data-git-add-repo-native-pick]")).toBeNull();

    // Desktop shell mode: native button visible and updates input + listing
    renderModal(true, true);
    await flushMicrotasks();
    const nativeBtn = document.body.querySelector<HTMLButtonElement>(
      "[data-git-add-repo-native-pick]",
    );
    expect(nativeBtn).not.toBeNull();

    click(nativeBtn);
    await flushMicrotasks();
    const input = document.body.querySelector<HTMLInputElement>("input[type='text']");
    expect(input?.value).toBe("/workspace/picked-repo");
    expect(listDirectory).toHaveBeenCalledWith("/workspace/picked-repo", expect.any(AbortSignal));

    // Cancel keeps current input with no error
    click(nativeBtn);
    await flushMicrotasks();
    expect(input?.value).toBe("/workspace/picked-repo");
    expect(document.body.querySelector("[role='alert']")).toBeNull();

    // Closing modal while native pick is pending discards the late result
    click(nativeBtn);
    await flushMicrotasks();
    renderModal(false, true);
    renderModal(true, true);
    await flushMicrotasks();
    pending.resolve("/workspace/stale-repo");
    await flushMicrotasks();
    expect(document.body.querySelector<HTMLInputElement>("input[type='text']")?.value).toBe(
      "/workspace",
    );
  });
});
