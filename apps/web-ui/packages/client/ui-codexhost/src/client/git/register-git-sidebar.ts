/**
 * Register the lazy-loaded Git workbench tab in CodexHost Web's right sidebar.
 *
 * Contributes:
 * - `sidebarRightTabs` definition (`kind: "git"`, `id: "@codexhost/ui-sidebar-git"`) + guide card
 * - Keyed `sidebar.right.pane.tab` body (`LazyGitBody`) and `sidebar.right.pane.tab.title` (`GitTitle`)
 * - Non-conflicting `workspace.git` keyboard shortcut
 * - Native `conversation.input` composer bridge for diff comments & AI commit message prompts
 */
import { canPickNativeDirectory, pickNativeDirectory } from "@deepseek-ai/dsh-client-store";
import type { Context as ClientContext } from "@deepseek-ai/cordis";
import type { ShortcutCommandId } from "@deepseek-ai/dsh-client-shortcuts/client";
import type { InputActions, SessionInput } from "@deepseek-ai/dsh-client-ui-conversation/client";
import type {} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type {} from "@deepseek-ai/dsh-client-ui-renderer/client";
import type {} from "@deepseek-ai/dsh-client-ui-session/client";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar-right/client";
import type {} from "@deepseek-ai/dsh-client-ui-workspace/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { GuideArtworkGit } from "./GitIcon.tsx";
import { GitTitle, type GitTitleInjected } from "./GitTitle.tsx";
import { LazyGitBody, type LazyGitBodyInjected } from "./LazyGitBody.tsx";
import { loaders as localeLoaders } from "./git-locales.ts";
import type {} from "./git-locales.ts";
import { LazyGitWorkbenchStore, type GitStoreHandle } from "./git-store-loader.ts";

const GIT_LOCALE_NS = "codexhostGit";

export const GIT_TAB_KIND = "git";
export const GIT_TAB_ID = "@codexhost/ui-sidebar-git";
export const GIT_SHORTCUT_ID = "workspace.git" as ShortcutCommandId;

declare module "@deepseek-ai/dsh-client-ui-sidebar-right/client" {
  interface SidebarRightTabParamsMap {
    /** Optional initial section to reveal when opening the Git workbench tab. */
    git: { readonly section?: "changes" | "commits" };
  }
}

interface SessionInputShellLike extends SessionInput {
  readonly actions?: Pick<InputActions, "captureInsertion" | "insertText" | "persistDraft">;
}

/**
 * Append plain text into a session's active composer through `ui-conversation`'s
 * native input facade, preserving inline reference chips and undo history when available.
 */
export function insertTextToSessionComposer(
  ctx: ClientContext,
  sessionId: string,
  text: string,
): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return false;
  const conversation = ctx.get("conversation");
  if (!conversation) return false;
  const id = sessionId as SessionId;
  const binding = ctx.sessions.binding(id);
  if (!binding) return false;
  const sessionSnap = binding.session.getSnapshot();
  if (sessionSnap.removed) return false;
  if (conversation.blocks.storeFor(id).getSnapshot() !== undefined) return false;

  let sessionInput: SessionInputShellLike;
  try {
    sessionInput = conversation.input.for(binding.ctx) as SessionInputShellLike;
  } catch {
    return false;
  }

  const snap = sessionInput.state.getSnapshot();
  if (snap.phase === "adjudicating" || snap.phase === "submitting") return false;

  const existing = snap.draft;
  const separator = existing.trim().length === 0 ? "" : existing.endsWith("\n") ? "\n" : "\n\n";
  const payload = `${separator}${trimmed}`;

  if (
    typeof sessionInput.actions?.captureInsertion === "function" &&
    typeof sessionInput.actions.insertText === "function"
  ) {
    const span = sessionInput.actions.captureInsertion("end");
    if (sessionInput.actions.insertText(payload, span)) {
      sessionInput.actions.persistDraft?.();
      sessionInput.focus();
      return true;
    }
  }

  const nextDraft = existing.trim().length === 0 ? trimmed : `${existing.trimEnd()}\n\n${trimmed}`;
  sessionInput.setDraft(nextDraft);
  sessionInput.focus();
  return true;
}

export function registerGitSidebar(ctx: ClientContext, sharedStore?: GitStoreHandle): void {
  const t = ctx.locale.bind(GIT_LOCALE_NS);
  const ownsStore = sharedStore === undefined;
  const store = sharedStore ?? new LazyGitWorkbenchStore();

  ctx.effect(
    () => ctx.locale.registerLazy(GIT_LOCALE_NS, localeLoaders, { defer: "post-paint" }),
    "ui-codexhost: git workbench dictionaries",
  );

  if (ownsStore) {
    ctx.effect(() => () => store.dispose(), "ui-codexhost: git workbench store");
  }

  ctx.inject(["shortcuts"], (scope) => {
    scope.effect(
      () =>
        scope.shortcuts.register({
          id: GIT_SHORTCUT_ID,
          label: () => t("guide.title"),
          aliases: ["git", "source control", "changes", "diff"],
          defaults: {
            "desktop:macos": { code: "KeyG", modifiers: ["primary", "shift"] },
            "desktop:windows": { code: "KeyG", modifiers: ["primary", "shift"] },
            "desktop:linux": { code: "KeyG", modifiers: ["primary", "shift"] },
            "web:macos": { code: "KeyG", modifiers: ["primary", "shift"] },
            "web:windows": { code: "KeyG", modifiers: ["primary", "shift"] },
          },
          regions: ["page", "editable", "terminal"],
          modals: [],
          resolve: ({ target: element }) => {
            const target = scope.sidebarRight.commandTarget(element);
            if (target === undefined) {
              return { status: "blocked", reason: t("shortcut.noSession") };
            }
            return {
              status: "handled",
              run: () => {
                scope.sidebarRight.openTabFromTarget(GIT_TAB_KIND, target);
              },
            };
          },
        }),
      "ui-codexhost: git workbench shortcut",
    );
  });

  ctx.effect(
    () =>
      ctx.sidebarRightTabs.register({
        id: GIT_TAB_ID,
        kind: GIT_TAB_KIND,
        priority: "builtin",
        title: () => t("type.label"),
        guide: [
          {
            id: "workspace",
            commandId: GIT_SHORTCUT_ID,
            order: 25,
            title: () => t("guide.title"),
            description: () => t("guide.description"),
            icon: GuideArtworkGit,
          },
        ],
      }),
    "ui-codexhost: git sidebar tab type",
  );

  const bodyInject: LazyGitBodyInjected = {
    store,
    insertTextToChat: (sessionId, text) => insertTextToSessionComposer(ctx, sessionId, text),
    getLocale: () => ctx.locale.getLocale().active,
    listDirectory: (path, signal) => {
      const uiWorkspace = ctx.get("uiWorkspace");
      if (!uiWorkspace || typeof uiWorkspace.listDirectory !== "function") {
        return Promise.reject(new Error("Directory browsing is unavailable."));
      }
      return uiWorkspace.listDirectory(path, signal);
    },
    pickDirectory: (options) => {
      if (canPickNativeDirectory()) {
        return pickNativeDirectory({
          ...(options?.defaultPath ? { defaultPath: options.defaultPath } : {}),
          title: t("repos.addModalTitle"),
        });
      }
      const uiWorkspace = ctx.get("uiWorkspace");
      if (!uiWorkspace || typeof uiWorkspace.pickDirectory !== "function") {
        return Promise.resolve(null);
      }
      return uiWorkspace.pickDirectory(options);
    },
    canBrowseDirectories: () => {
      const uiWorkspace = ctx.get("uiWorkspace");
      return typeof uiWorkspace?.listDirectory === "function";
    },
    canPickNativeDirectory: () => canPickNativeDirectory(),
  };

  ctx.effect(
    () =>
      ctx.slots.inject("sidebar.right.pane.tab", () =>
        ctx.slots.register(
          {
            name: "sidebar.right.pane.tab",
            key: GIT_TAB_ID,
            locale: GIT_LOCALE_NS,
            inject: (): LazyGitBodyInjected => bodyInject,
          },
          LazyGitBody,
        ),
      ),
    "ui-codexhost: git sidebar tab body",
  );

  ctx.effect(
    () =>
      ctx.slots.inject("sidebar.right.pane.tab.title", () =>
        ctx.slots.register(
          {
            name: "sidebar.right.pane.tab.title",
            key: GIT_TAB_ID,
            locale: GIT_LOCALE_NS,
            inject: (): GitTitleInjected => ({ store }),
          },
          GitTitle,
        ),
      ),
    "ui-codexhost: git sidebar tab title",
  );
}
