/** Register Separate worktrees dock action, locales, and # picker entry. */
import { useSyncExternalStore, type ReactNode } from "react";
import type { Context } from "@deepseek-ai/cordis";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { InputTriggerCandidate } from "@deepseek-ai/dsh-client-ui-input-trigger/client";

import {
  isEligibleParent,
  SeparateWorktreesAction,
  type SeparateWorktreesActionInjected,
  type SeparateWorktreesDraftHandle,
} from "./SeparateWorktreesAction.tsx";
import {
  SeparateWorktreesDialog,
  prefillWorktreeTargetsFromDraft,
} from "./SeparateWorktreesDialog.tsx";
import {
  en,
  WORKTREES_LOCALE_NS,
  zh,
  type WorktreesLocaleKey,
} from "./delegation-worktrees-locales.ts";
import {
  extractLocalHarnessMentionsFromDraft,
  shouldOfferSeparateWorktrees,
  type WorktreeCatalogHarness,
  type WorktreeDraftTarget,
} from "./delegation-worktrees-model.ts";

declare module "@deepseek-ai/dsh-client-ui-slots" {
  interface LocaleNamespaceMap {
    [WORKTREES_LOCALE_NS]: WorktreesLocaleKey;
  }
}

const PICKER_SOURCE = "codexhost-separate-worktrees";

interface OpenRequest {
  readonly parentThreadId: string;
  readonly initialTargets: readonly WorktreeDraftTarget[];
  readonly catalog: readonly WorktreeCatalogHarness[];
}

function createOpenStore() {
  let request: OpenRequest | undefined;
  const listeners = new Set<() => void>();
  const emit = (): void => {
    for (const listener of listeners) listener();
  };
  return {
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot(): OpenRequest | undefined {
      return request;
    },
    open(next: OpenRequest): void {
      request = next;
      emit();
    },
    close(): void {
      if (request === undefined) return;
      request = undefined;
      emit();
    },
  };
}

function isLocalParentThread(ctx: Context, sessionId: SessionId): boolean {
  return isEligibleParent(
    ctx.sessions.list.getSnapshot(),
    sessionId,
    (id) => ctx.sessions.subagentAddress(id) !== undefined,
  );
}

function readCatalog(ctx: Context): readonly WorktreeCatalogHarness[] {
  const groups = ctx.modelDirectories?.harnessCatalog.getSnapshot().value?.groups ?? [];
  return groups.map((group: { id: string; name: string }) => ({
    id: group.id,
    name: group.name,
  }));
}

function readDraft(ctx: Context, sessionId: SessionId): SeparateWorktreesDraftHandle | undefined {
  const scope = ctx.sessions.scope(sessionId);
  const input = scope?.get("conversation")?.input.for(scope);
  if (!input) return undefined;
  return {
    subscribe: (listener) => input.state.subscribe(listener),
    getSnapshot: () => input.draftSnapshot,
  };
}

function draftMentions(ctx: Context, sessionId: SessionId) {
  const handle = readDraft(ctx, sessionId);
  const snapshot = handle?.getSnapshot() ?? { text: "", references: [] };
  return extractLocalHarnessMentionsFromDraft(snapshot.text, snapshot.references);
}

function SeparateWorktreesOverlay({
  overlayStore,
  openSession,
  t,
}: {
  readonly overlayStore: ReturnType<typeof createOpenStore>;
  readonly openSession: (sessionId: string) => void;
  readonly t: import("@deepseek-ai/dsh-client-ui-slots").TranslateNS<typeof WORKTREES_LOCALE_NS>;
}): ReactNode {
  const request = useSyncExternalStore(
    overlayStore.subscribe,
    overlayStore.getSnapshot,
    overlayStore.getSnapshot,
  );
  if (request === undefined) return null;
  return (
    <SeparateWorktreesDialog
      open
      parentThreadId={request.parentThreadId}
      initialTargets={request.initialTargets}
      catalog={request.catalog}
      t={t}
      onClose={() => overlayStore.close()}
      onOpenThread={(threadId) => {
        openSession(threadId);
        overlayStore.close();
      }}
    />
  );
}

export function registerSeparateWorktrees(
  ctx: Context,
  options: {
    readonly openSession: (sessionId: string) => void;
  },
): void {
  const openStore = createOpenStore();

  ctx.effect(
    () => ctx.locale.register(WORKTREES_LOCALE_NS, { zh, en }),
    "ui-codexhost: separate worktrees dictionaries",
  );

  const t = ctx.locale.bind(WORKTREES_LOCALE_NS);

  const inject = (): SeparateWorktreesActionInjected => ({
    sessionsList: ctx.sessions.list,
    readCatalog: () => readCatalog(ctx),
    readDraft: (sessionId) => readDraft(ctx, sessionId),
    isSubagent: (sessionId) => ctx.sessions.subagentAddress(sessionId) !== undefined,
    openSession: options.openSession,
  });

  ctx.slots.inject("conversation.input.dock", () =>
    ctx.slots.register(
      {
        name: "conversation.input.dock",
        id: "codexhost.separate-worktrees",
        order: 8,
        locale: WORKTREES_LOCALE_NS,
        inject,
      },
      SeparateWorktreesAction,
    ),
  );

  ctx.slots.inject("shell.overlay", () =>
    ctx.slots.register(
      {
        name: "shell.overlay",
        id: "codexhost.separate-worktrees-overlay",
        locale: WORKTREES_LOCALE_NS,
        inject: () => ({
          overlayStore: openStore,
          openSession: options.openSession,
        }),
      },
      SeparateWorktreesOverlay,
    ),
  );

  const openFromSession = (sessionId: SessionId): void => {
    if (!isLocalParentThread(ctx, sessionId)) return;
    const handle = readDraft(ctx, sessionId);
    const snapshot = handle?.getSnapshot() ?? { text: "", references: [] };
    const catalog = readCatalog(ctx);
    openStore.open({
      parentThreadId: sessionId,
      catalog,
      initialTargets: prefillWorktreeTargetsFromDraft(snapshot.text, snapshot.references, catalog),
    });
  };

  ctx.effect(
    () =>
      ctx.inputTriggers?.registerSource({
        trigger: "@",
        aliases: ["#"],
        name: PICKER_SOURCE,
        launcher: "command",
        launcherOrder: 25,
        order: 5,
        showGroupTitle: false,
        codec: {
          clipboardText: (ref) => ref,
          serialize: async (ref) => ref,
        },
        subscribeCandidates: (_session, listener) => {
          const offSessions = ctx.sessions.list.subscribe(listener);
          const offCatalog = ctx.modelDirectories?.harnessCatalog.subscribe(listener) ?? (() => {});
          return () => {
            offSessions();
            offCatalog();
          };
        },
        candidates: async ({ sessionId }, req) => {
          if (!isLocalParentThread(ctx, sessionId)) return [];
          if (!shouldOfferSeparateWorktrees(draftMentions(ctx, sessionId))) return [];
          const query = req.query.toLocaleLowerCase();
          if (
            query &&
            !["separate", "worktree", "worktrees", "独立", "工作树"].some(
              (token) => query.includes(token) || token.includes(query),
            )
          ) {
            return [];
          }
          const row: InputTriggerCandidate = {
            name: t("action.label"),
            label: t("action.label"),
            value: "open",
            section: t("dialog.title"),
            description: t("action.title"),
          };
          return [row];
        },
        onPick: (pick) => {
          if (pick.candidate.value !== "open") return "handled";
          openFromSession(pick.session.sessionId);
          return "handled";
        },
      }),
    "ui-codexhost: separate worktrees picker",
  );
}
