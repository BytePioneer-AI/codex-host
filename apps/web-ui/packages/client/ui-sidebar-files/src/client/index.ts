/**
 * Browser half: register `files` as a right-Sidebar tab type.
 *
 * The public two-stage path, unmodified: the type into `ctx.sidebarRightTabs`,
 * the body into the keyed `sidebar.right.pane.tab` seat and the chip title into
 * the keyed `sidebar.right.pane.tab.title` seat, both under the type's `id`.
 *
 * The file split is this package's layering: what the type IS
 * (`definition.tsx`), what it keeps (`store.ts`), how it lists (`face.ts`), what
 * it draws (`FilesBody.tsx`, `FilesTitle.tsx`), what it says (`locales.ts`),
 * and this module, which only wires them together.
 */
import { useSyncExternalStore } from "react";
import type { ShortcutCommandId } from "@deepseek-ai/dsh-client-shortcuts/client";
import type { Context as ClientContext } from "@deepseek-ai/cordis";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type {} from "@deepseek-ai/dsh-api-remotes/client";
import type {} from "@deepseek-ai/dsh-client-ui-renderer/client";
import type {} from "@deepseek-ai/dsh-client-ui-session/client";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar-right/client";
import { FILES_ID, filesDefinition } from "./definition.tsx";
import { createList, createWatch, filesFace } from "./face.ts";
import { FilesBody } from "./FilesBody.tsx";
import { FilesTitle } from "./FilesTitle.tsx";
import { loaders as localeLoaders } from "./locales.ts";
import { createFilesStore } from "./store.ts";
import type {} from "@deepseek-ai/dsh-client-ui-input-trigger/client";
import {
  fileMentionAccess,
  fileMentionSource,
  type FileMentionSessionRow,
} from "./file-mentions.ts";

export type { SidebarFilesKey } from "./locales.ts";
export type { DirLevel, FilesState, FilesTabState, LevelState } from "./store.ts";
export type { FilesInjected, ListWorkspaceDirectory, WorkspaceFilesListRemote } from "./face.ts";
export type { FilesBodyProps } from "./FilesBody.tsx";

declare module "@deepseek-ai/dsh-client-ui-sidebar-right/client" {
  interface SidebarRightTabParamsMap {
    /** Root directory in the Session's workspace, absolute or workspace-relative. */
    files: { readonly directory: string };
  }
}

declare module "@deepseek-ai/dsh-client-ui-slots" {
  interface SlotMap {
    /** Workspace directory actions before the file tree's reload control. */
    "sidebar.right.tab.files.actions": {
      kind: "list";
      scope: "session";
      owner: {
        /** Absolute directory path displayed by the file tree. */
        readonly absolutePath: string;
      };
    };
  }
}

/** This package's copy namespace. */
const NS = "sidebarFiles";

/**
 * Required browser services: the tab registry, the keyed seat, the Remote
 * carrier and its namespace, and copy.
 */
export const inject = [
  "slots",
  "locale",
  "sidebarRightTabs",
  "sidebarRight",
  "remote",
  "remote.workspaceFiles",
];

/**
 * Client plugin body: register the type, its dictionaries, its body, and its chip title.
 * @param ctx - client root context carrying the registry, the slots, and the Remote face.
 */
export function apply(ctx: ClientContext): void {
  const t = ctx.locale.bind(NS);
  ctx.inject(["inputTriggers", "sessions", "remote.fileReferences"], (scope) => {
    const accessFor = (id: Parameters<typeof fileMentionAccess>[0]) =>
      fileMentionAccess(
        id,
        scope.sessions.list.getSnapshot().byId[id] as FileMentionSessionRow | undefined,
      );
    scope.effect(
      () =>
        scope.inputTriggers.registerSource(
          fileMentionSource(
            scope.remote,
            (id) => accessFor(id) === "enabled",
            t,
            (id) => accessFor(id) === "disabled",
          ),
        ),
      "ui-sidebar-files: workspace mentions",
    );
  });
  ctx.inject(["shortcuts"], (ctx) => {
    ctx.effect(
      () =>
        ctx.shortcuts.register({
          id: "workspace.files" as ShortcutCommandId,
          label: () => t("guide.title"),
          aliases: ["workspace files", "files"],
          defaults: {
            "desktop:macos": { code: "KeyP", modifiers: ["primary"] },
            "desktop:windows": { code: "KeyP", modifiers: ["primary"] },
            "desktop:linux": { code: "KeyP", modifiers: ["primary"] },
            "web:macos": { code: "KeyP", modifiers: ["primary", "alt"] },
            "web:windows": { code: "KeyP", modifiers: ["primary", "alt"] },
          },
          // Each tab plugin owns its command's availability, localized refusal, and tab kind.
          /* jscpd:ignore-start */
          regions: ["page", "editable", "terminal"],
          modals: [],
          resolve: ({ target: element }) => {
            const target = ctx.sidebarRight.commandTarget(element);
            if (target === undefined) return { status: "blocked", reason: t("shortcut.noSession") };
            return {
              status: "handled",
              run: () => {
                ctx.sidebarRight.openTabFromTarget("files", target);
              },
            };
          },
          /* jscpd:ignore-end */
        }),
      "ui-sidebar-files: shortcut",
    );
  });
  ctx.effect(
    () => ctx.sidebarRightTabs.register(filesDefinition(t)),
    "ui-sidebar-files: files type",
  );
  ctx.effect(() => ctx.locale.registerLazy(NS, localeLoaders), "ui-sidebar-files: dictionaries");

  const store = createFilesStore();
  type FileReferencesService = {
    readonly list: (
      sessionId: Parameters<typeof fileMentionAccess>[0],
      query: string,
      signal?: AbortSignal,
    ) => Promise<
      import("@deepseek-ai/dsh-api-remotes/client").RemoteResult<
        readonly import("@deepseek-ai/dsh-file-reference/types").FileReferenceCandidate[]
      >
    >;
  };
  let fileRefs: FileReferencesService | undefined;
  ctx.inject(["remote.fileReferences"], (scope) => {
    fileRefs = (scope.remote as unknown as { readonly fileReferences?: FileReferencesService })
      .fileReferences;
    return () => {
      fileRefs = undefined;
    };
  });
  const searchPaths = (
    id: Parameters<typeof fileMentionAccess>[0],
    query: string,
    signal: AbortSignal,
  ) =>
    fileRefs === undefined
      ? Promise.resolve({
          ok: false as const,
          error: {
            code: "remote/workspace-files-unsupported",
            message: "fileReferences service unavailable",
          },
        })
      : fileRefs.list(id, query, signal);

  interface WorkspaceSnapshotItem {
    readonly path: string;
    readonly rootPaths?: readonly string[];
    readonly sessionIds: readonly SessionId[];
    readonly remote?: unknown;
  }
  interface WorkspacesListLike {
    readonly getSnapshot: () => { readonly items: readonly WorkspaceSnapshotItem[] };
    readonly subscribe: (listener: () => void) => () => void;
  }
  const EMPTY_ROOTS: readonly string[] = [];
  const normalizePathKey = (raw: string): string => {
    const clean = raw.replaceAll("\\", "/").replace(/\/+$/u, "");
    return clean === "" ? "/" : clean;
  };
  let workspacesList: WorkspacesListLike | undefined;
  const workspaceListeners = new Set<() => void>();
  const notifyWorkspaceListeners = (): void => {
    for (const listener of workspaceListeners) listener();
  };
  ctx.inject(["workspaces" as never], (scope) => {
    const list = (
      scope as unknown as { readonly workspaces?: { readonly list?: WorkspacesListLike } }
    ).workspaces?.list;
    workspacesList = list;
    const unsubscribe = list?.subscribe(notifyWorkspaceListeners);
    notifyWorkspaceListeners();
    return () => {
      unsubscribe?.();
      if (workspacesList === list) workspacesList = undefined;
      notifyWorkspaceListeners();
    };
  });
  const subscribeWorkspaces = (listener: () => void): (() => void) => {
    workspaceListeners.add(listener);
    return () => {
      workspaceListeners.delete(listener);
    };
  };
  const workspaceRootsFor = (sessionId: SessionId) => {
    let lastKey = "";
    let lastRoots: readonly string[] = EMPTY_ROOTS;
    return (cwd?: string): readonly string[] => {
      const getSnapshot = (): readonly string[] => {
        if (workspacesList === undefined) return EMPTY_ROOTS;
        const items = workspacesList.getSnapshot().items;
        let owner = items.find((item) => item.sessionIds.includes(sessionId));
        if (owner === undefined && cwd !== undefined && cwd !== "") {
          const cwdKey = normalizePathKey(cwd);
          owner =
            items.find((item) => item.remote == null && normalizePathKey(item.path) === cwdKey) ??
            items.find(
              (item) =>
                item.remote == null &&
                (item.rootPaths ?? []).some((rootPath) => normalizePathKey(rootPath) === cwdKey),
            );
        }
        const next =
          owner === undefined
            ? EMPTY_ROOTS
            : owner.rootPaths !== undefined && owner.rootPaths.length > 0
              ? owner.rootPaths
              : [owner.path];
        const key = next.join("\0");
        if (key === lastKey) return lastRoots;
        lastKey = key;
        lastRoots = next;
        return lastRoots;
      };
      return useSyncExternalStore(subscribeWorkspaces, getSnapshot, getSnapshot);
    };
  };

  const inject = filesFace(
    createList(ctx.remote),
    createWatch(ctx.remote),
    searchPaths,
    workspaceRootsFor,
  );
  ctx.effect(
    () =>
      ctx.slots.inject("sidebar.right.pane.tab", () =>
        ctx.slots.register(
          {
            name: "sidebar.right.pane.tab",
            key: FILES_ID,
            locale: NS,
            store,
            inject,
            children: { "sidebar.right.tab.files.actions": { kind: "list", scope: "session" } },
          },
          FilesBody,
        ),
      ),
    "ui-sidebar-files: files tab body",
  );
  ctx.effect(
    () =>
      ctx.slots.inject("sidebar.right.pane.tab.title", () =>
        ctx.slots.register({ name: "sidebar.right.pane.tab.title", key: FILES_ID }, FilesTitle),
      ),
    "ui-sidebar-files: files tab title",
  );
}
