import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { SettingsRow, Switch } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import {
  clearComposerSuggestion,
  composerSuggestionFor,
  composerSuggestionsEnabled,
  requestComposerSuggestion,
  setComposerSuggestionsEnabled,
  subscribeComposerSuggestions,
} from "./composer-suggestions.ts";
import css from "./ComposerSuggestion.module.css";

type SuggestionProps = PropsRuntime<"conversation.input.suggestion"> &
  PropsLocale<"codexhostImport">;

function subscribePageVisibility(listener: () => void): () => void {
  if (typeof document === "undefined") return () => {};
  document.addEventListener("visibilitychange", listener);
  return () => document.removeEventListener("visibilitychange", listener);
}

function pageVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState === "visible";
}

export function ComposerSuggestionSetting({
  t,
}: PropsRuntime<"settings.general.item"> & PropsLocale<"codexhostImport">): ReactNode {
  const enabled = useSyncExternalStore(subscribeComposerSuggestions, composerSuggestionsEnabled);
  return (
    <SettingsRow
      title={t("suggestion.title")}
      description={t("suggestion.description")}
      control={
        <Switch
          label={t("suggestion.title")}
          checked={enabled}
          onChange={setComposerSuggestionsEnabled}
        />
      }
    />
  );
}

export function ComposerSuggestion({
  t,
  sessionId,
  useSession,
  useProjection,
  useInput,
  inputActions,
  locked,
  menuOpen,
  bindKeys,
  composing,
}: SuggestionProps): ReactNode {
  const enabled = useSyncExternalStore(subscribeComposerSuggestions, composerSuggestionsEnabled);
  const threadId = sessionId;
  const suggestion = useSyncExternalStore(subscribeComposerSuggestions, () =>
    composerSuggestionFor(threadId),
  );
  const visiblePage = useSyncExternalStore(subscribePageVisibility, pageVisible);
  const running = useSession((state) => state.running) ?? false;
  const open =
    useSession((state) => state.openState === "open" && !state.removed && !state.blank) ?? false;
  const submitting =
    useSession((state) => state.pendingSubmissions.length > 0 || state.awaitingFirstTurn) ?? false;
  const hasQueuedMessages = useInput((state) => state.queue.length > 0) ?? false;
  const harness = useProjection("harnessIdentity");
  const connection = useProjection("nativeConnection");
  const local = !threadId.startsWith("web-remote:");
  const blocked =
    locked ||
    running ||
    submitting ||
    (connection !== undefined && connection?.state !== "connected") ||
    !open ||
    harness?.id !== "codex" ||
    !local;
  const [dismissedTurn, setDismissedTurn] = useState<string | null>(null);

  const observedThread = useRef(threadId);
  const wasRunning = useRef(running);
  const pendingFinish = useRef(false);
  const requested = useRef(false);
  const previousEnabled = useRef(enabled);

  useEffect(() => {
    setDismissedTurn(null);
  }, [threadId]);

  useEffect(() => {
    if (previousEnabled.current && !enabled) {
      pendingFinish.current = false;
      clearComposerSuggestion(threadId);
      void requestComposerSuggestion(threadId, "cancel");
    }
    previousEnabled.current = enabled;
  }, [enabled, threadId]);

  useEffect(() => {
    if (!enabled) return;
    if (running) {
      clearComposerSuggestion(threadId);
      if (requested.current) {
        requested.current = false;
        void requestComposerSuggestion(threadId, "cancel");
      }
    }
  }, [enabled, running, threadId]);

  useEffect(() => {
    if (!enabled || !hasQueuedMessages) return;
    clearComposerSuggestion(threadId);
    if (requested.current) {
      requested.current = false;
      void requestComposerSuggestion(threadId, "cancel");
    }
  }, [enabled, hasQueuedMessages, threadId]);

  useEffect(() => {
    return () => {
      clearComposerSuggestion(threadId);
      if (requested.current) {
        requested.current = false;
        if (composerSuggestionsEnabled()) {
          void requestComposerSuggestion(threadId, "cancel");
        }
      }
    };
  }, [threadId]);

  useEffect(() => {
    if (observedThread.current !== threadId) {
      observedThread.current = threadId;
      wasRunning.current = running;
      pendingFinish.current = false;
      return;
    }
    const finished = wasRunning.current && !running;
    wasRunning.current = running;
    if (running) pendingFinish.current = false;
    else if (finished) pendingFinish.current = true;
  }, [running, threadId]);

  useEffect(() => {
    if (!pendingFinish.current || !enabled || running) return;
    if (blocked || menuOpen || !visiblePage || composing()) return;
    pendingFinish.current = false;
    requested.current = true;
    void requestComposerSuggestion(threadId, "request");
  }, [running, enabled, blocked, menuOpen, visiblePage, composing, threadId]);

  const show =
    enabled &&
    !blocked &&
    !menuOpen &&
    visiblePage &&
    suggestion !== undefined &&
    suggestion.sourceTurnId !== dismissedTurn;

  useEffect(() => {
    if (!show || suggestion === undefined) return;
    return bindKeys((key) => {
      if (!show || suggestion === undefined) return false;
      if (key === "Escape") {
        setDismissedTurn(suggestion.sourceTurnId);
        return true;
      }
      if (composing() || !composerSuggestionsEnabled()) return false;
      const span = inputActions.captureInsertion("end");
      if (span.start !== 0 || span.end !== 0) return false;
      if (!inputActions.insertText(suggestion.text, span)) return false;
      clearComposerSuggestion(threadId);
      return true;
    });
  });

  if (!show || suggestion === undefined) return null;
  return (
    <div
      className={css.ghost}
      data-composer-suggestion=""
      role="status"
      dir="auto"
      title={t("suggestion.hint")}
    >
      {suggestion.text}
    </div>
  );
}
