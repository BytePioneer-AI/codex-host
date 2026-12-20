/**
 * Discoverable Separate worktrees entry above the composer for multi-Harness # drafts.
 * Normal # insert and shared-folder send stay unchanged; this never sends.
 */
import { useCallback, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { HostObservable, PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import { Button } from "@deepseek-ai/dsh-client-ui-primitives";

import {
  SeparateWorktreesDialog,
  prefillWorktreeTargetsFromDraft,
} from "./SeparateWorktreesDialog.tsx";
import { WORKTREES_LOCALE_NS } from "./delegation-worktrees-locales.ts";
import {
  extractLocalHarnessMentionsFromDraft,
  shouldOfferSeparateWorktrees,
  type WorktreeCatalogHarness,
  type WorktreeDraftTarget,
} from "./delegation-worktrees-model.ts";
import css from "./SeparateWorktreesAction.module.css";

export interface SeparateWorktreesDraftHandle {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => {
    readonly text: string;
    readonly references: readonly { readonly ref: string; readonly label?: string }[];
  };
}

export interface SeparateWorktreesActionInjected {
  readonly sessionsList: HostObservable<SessionListState>;
  readonly readCatalog: () => readonly WorktreeCatalogHarness[];
  readonly readDraft: (sessionId: SessionId) => SeparateWorktreesDraftHandle | undefined;
  readonly isSubagent: (sessionId: SessionId) => boolean;
  readonly openSession: (sessionId: string) => void;
}

export type SeparateWorktreesActionProps = PropsRuntime<"conversation.input.dock"> &
  PropsLocale<typeof WORKTREES_LOCALE_NS> &
  SeparateWorktreesActionInjected;

export function isEligibleParent(
  sessions: SessionListState,
  sessionId: SessionId,
  isSubagent: (id: SessionId) => boolean,
): boolean {
  const row = sessions.byId[sessionId];
  return (
    !!row &&
    !row.blank &&
    !isSubagent(sessionId) &&
    row.projectionValues?.nativeDiscovery === true &&
    row.projectionValues.threadReference?.hostId === "local" &&
    !row.projectionValues.remoteHost
  );
}

const EMPTY_DRAFT = {
  text: "",
  references: [] as readonly { readonly ref: string; readonly label?: string }[],
};

export function SeparateWorktreesAction({
  sessionId,
  sessionsList,
  readCatalog,
  readDraft,
  isSubagent,
  openSession,
  t,
}: SeparateWorktreesActionProps): ReactNode {
  const [open, setOpen] = useState(false);
  const [seed, setSeed] = useState<readonly WorktreeDraftTarget[]>([]);

  const sessions = useSyncExternalStore(
    useCallback((listener) => sessionsList.subscribe(listener), [sessionsList]),
    useCallback(() => sessionsList.getSnapshot(), [sessionsList]),
    useCallback(() => sessionsList.getSnapshot(), [sessionsList]),
  );
  const [catalogRows, setCatalogRows] = useState<readonly WorktreeCatalogHarness[]>([]);
  const draftHandle = useMemo(
    () => (sessionId !== undefined ? readDraft(sessionId as SessionId) : undefined),
    [sessionId, readDraft],
  );
  const draft = useSyncExternalStore(
    useCallback((listener) => draftHandle?.subscribe(listener) ?? (() => {}), [draftHandle]),
    useCallback(() => draftHandle?.getSnapshot() ?? EMPTY_DRAFT, [draftHandle]),
    useCallback(() => draftHandle?.getSnapshot() ?? EMPTY_DRAFT, [draftHandle]),
  );

  const mentions = useMemo(
    () => extractLocalHarnessMentionsFromDraft(draft.text, draft.references),
    [draft],
  );

  if (!sessionId) return null;
  const id = sessionId as SessionId;
  if (!isEligibleParent(sessions, id, isSubagent)) return null;
  if (!shouldOfferSeparateWorktrees(mentions)) return null;

  return (
    <div className={css.bar}>
      <Button
        type="button"
        variant="outline"
        className={css.button}
        title={t("action.title")}
        aria-label={t("action.label")}
        onClick={() => {
          const catalog = readCatalog();
          setCatalogRows(catalog);
          setSeed(prefillWorktreeTargetsFromDraft(draft.text, draft.references, catalog));
          setOpen(true);
        }}
      >
        {t("action.label")}
      </Button>
      <SeparateWorktreesDialog
        open={open}
        parentThreadId={id}
        initialTargets={seed}
        catalog={catalogRows}
        onClose={() => setOpen(false)}
        onOpenThread={(threadId) => {
          openSession(threadId);
          setOpen(false);
        }}
        t={t}
      />
    </div>
  );
}
