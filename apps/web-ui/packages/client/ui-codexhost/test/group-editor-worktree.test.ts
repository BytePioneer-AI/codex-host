// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GROUPS_INSPECT_CWD_METHOD,
  type GroupRoom,
  type GroupsInspectCwdResult,
} from "@codexhost/shared-contracts";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceSnapshot } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { HostObservable, TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { setGroupRpcTransport } from "../src/client/groups/api.ts";
import {
  GroupEditorModal,
  type GroupEditorModalProps,
} from "../src/client/groups/GroupEditorModal.tsx";
import { en, type GroupsLocaleKey } from "../src/client/groups/locales.ts";
import type { RolesPageCatalogState, RolesPageStoreState } from "../src/client/roles/RolesPage.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeObservable<T>(value: T): HostObservable<T> {
  return {
    getSnapshot: () => value,
    subscribe: () => () => {},
  };
}

function makeTranslator(): TranslateNS<"codexhostGroups"> {
  return ((key: GroupsLocaleKey, vars?: Record<string, string | number>) => {
    let text: string = en[key] ?? key;
    if (vars) {
      for (const [k, v] of Object.entries(vars)) {
        text = text.replaceAll(`{${k}}`, String(v));
      }
    }
    return text;
  }) as unknown as TranslateNS<"codexhostGroups">;
}

function makeBaseProps(
  workspaces: WorkspaceSnapshot["items"],
  overrides: Partial<GroupEditorModalProps> = {},
): GroupEditorModalProps {
  const rolesState: RolesPageStoreState = {
    roles: [],
    loading: false,
    error: null,
  };
  const catalogState: RolesPageCatalogState = {
    value: {
      groups: [
        {
          id: "codex",
          name: "Codex",
          models: [],
        },
      ],
    },
    loading: false,
    error: null,
  };
  const sessionsState: SessionListState = {
    byId: {},
    ids: [],
    loading: false,
  } as unknown as SessionListState;
  return {
    open: true,
    mode: "create",
    rolesStore: makeObservable(rolesState),
    loadRoles: async () => [],
    harnessCatalog: makeObservable(catalogState),
    workspacesList: makeObservable({
      items: workspaces,
      archivedSessionIds: [],
    } as unknown as WorkspaceSnapshot),
    sessionsList: makeObservable(sessionsState),
    onClose: vi.fn(),
    t: makeTranslator(),
    ...overrides,
  };
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("GroupEditorModal worktree toggle and auto-init notices", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    setGroupRpcTransport(undefined);
    act(() => {
      root.unmount();
    });
    host.remove();
    vi.restoreAllMocks();
  });

  const pickCodexMemberAndEnableWorktree = async () => {
    const codexRow = Array.from(document.querySelectorAll<HTMLElement>('[role="button"]')).find(
      (el) => el.textContent?.includes("Codex"),
    );
    expect(codexRow).toBeDefined();
    await act(async () => {
      codexRow!.click();
    });
    const worktreeSwitch = document.querySelector<HTMLElement>(
      '[role="switch"][aria-label="Isolated Worktree"]',
    );
    expect(worktreeSwitch).not.toBeNull();
    await act(async () => {
      worktreeSwitch!.click();
    });
    return worktreeSwitch!;
  };

  it("allows enabling Isolated Worktree on a non-Git folder, shows auto-init notice, and submits worktree: true", async () => {
    setGroupRpcTransport(async (method) => {
      if (method === GROUPS_INSPECT_CWD_METHOD) {
        return {
          isGitRepo: false,
          hasCommits: false,
          autoInitGitSupported: true,
        } satisfies GroupsInspectCwdResult as never;
      }
      throw new Error(`Unexpected RPC: ${method}`);
    });

    const onCreateRoom = vi.fn().mockResolvedValue({});
    act(() => {
      root.render(
        createElement(
          GroupEditorModal,
          makeBaseProps(
            [
              {
                workspaceId: "ws-1",
                path: "/tmp/blank-folder",
                title: "blank-folder",
                sessionIds: [],
              } as never,
            ],
            {
              onCreateRoom,
            },
          ),
        ),
      );
    });
    await flushMicrotasks();

    await pickCodexMemberAndEnableWorktree();
    const status = document.querySelector('[role="status"]');
    expect(status?.textContent).toBe(en["editor.worktreeAutoInitNoGit"]);

    const submitButton = Array.from(document.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Create group (1)"),
    );
    expect(submitButton).toBeDefined();
    await act(async () => {
      submitButton!.click();
    });

    expect(onCreateRoom).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultCwd: "/tmp/blank-folder",
        members: [expect.objectContaining({ kind: "harness", harnessId: "codex", worktree: true })],
      }),
    );
  });

  it("shows empty-commit auto-init notice on an unborn Git repository and omits notice on a committed repository", async () => {
    let inspectResponse: GroupsInspectCwdResult = {
      isGitRepo: true,
      hasCommits: false,
      autoInitGitSupported: true,
    };
    setGroupRpcTransport(async (method) => {
      if (method === GROUPS_INSPECT_CWD_METHOD) return inspectResponse as never;
      throw new Error(`Unexpected RPC: ${method}`);
    });

    act(() => {
      root.render(
        createElement(
          GroupEditorModal,
          makeBaseProps([
            {
              workspaceId: "ws-unborn",
              path: "/tmp/unborn-git",
              title: "unborn-git",
              sessionIds: [],
            } as never,
          ]),
        ),
      );
    });
    await flushMicrotasks();

    await pickCodexMemberAndEnableWorktree();
    expect(document.querySelector('[role="status"]')?.textContent).toBe(
      en["editor.worktreeAutoInitNoCommits"],
    );

    // Remount against a normal committed Git repository: worktree toggle stays available with no auto-init warning.
    inspectResponse = {
      isGitRepo: true,
      hasCommits: true,
      autoInitGitSupported: true,
    };
    act(() => {
      root.render(createElement(GroupEditorModal, makeBaseProps([], { open: false })));
    });
    act(() => {
      root.render(
        createElement(
          GroupEditorModal,
          makeBaseProps([
            {
              workspaceId: "ws-git",
              path: "/tmp/committed-git",
              title: "committed-git",
              sessionIds: [],
            } as never,
          ]),
        ),
      );
    });
    await flushMicrotasks();

    await pickCodexMemberAndEnableWorktree();
    expect(document.querySelector('[role="status"]')).toBeNull();
  });

  it("allows enabling Isolated Worktree when no workspace is bound (auto-allocated directory)", async () => {
    const onCreateRoom = vi.fn().mockResolvedValue({});
    act(() => {
      root.render(createElement(GroupEditorModal, makeBaseProps([], { onCreateRoom })));
    });
    await flushMicrotasks();

    await pickCodexMemberAndEnableWorktree();
    expect(document.querySelector('[role="status"]')?.textContent).toBe(
      en["editor.worktreeAutoInitProjectless"],
    );

    const submitButton = Array.from(document.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Create group (1)"),
    );
    await act(async () => {
      submitButton!.click();
    });

    expect(onCreateRoom).toHaveBeenCalledTimes(1);
    const payload = onCreateRoom.mock.calls[0]?.[0];
    expect(payload.defaultCwd).toBeUndefined();
    expect(payload.members).toEqual([
      expect.objectContaining({ kind: "harness", harnessId: "codex", worktree: true }),
    ]);
  });

  it("hides Isolated Worktree toggle for legacy remote peers that do not report autoInitGitSupported on non-Git workspaces", async () => {
    setGroupRpcTransport(async (method) => {
      if (method === GROUPS_INSPECT_CWD_METHOD) {
        return { isGitRepo: false } satisfies GroupsInspectCwdResult as never;
      }
      throw new Error(`Unexpected RPC: ${method}`);
    });

    const remoteRoom: GroupRoom = {
      roomId: "remote:room-1",
      title: "Remote Room",
      defaultCwd: "/srv/non-git",
      unmentionedPolicy: "none",
      allowAgentMentions: true,
      maxAgentHops: 5,
      lastSeq: 0,
      rosterVersion: 1,
      memoryVersion: 0,
      humanEpoch: 0,
      relayPaused: false,
      pinned: false,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      members: [],
      remote: {
        hostId: "remote-peer:1",
        displayName: "Peer",
        state: "connected",
      },
    };

    act(() => {
      root.render(
        createElement(
          GroupEditorModal,
          makeBaseProps([], { mode: "add-member", existingRoom: remoteRoom }),
        ),
      );
    });
    await flushMicrotasks();

    const codexRow = Array.from(document.querySelectorAll<HTMLElement>('[role="button"]')).find(
      (el) => el.textContent?.includes("Codex"),
    );
    await act(async () => {
      codexRow!.click();
    });
    expect(document.querySelector('[role="switch"][aria-label="Isolated Worktree"]')).toBeNull();
  });
});
