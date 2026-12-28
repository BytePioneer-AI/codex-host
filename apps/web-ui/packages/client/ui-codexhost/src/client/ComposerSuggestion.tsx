import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { SettingsRow, Switch } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import {
  clearComposerSuggestion,
  composerSuggestionFor,
  composerSuggestionsEnabled,
  setComposerSuggestionsEnabled,
  subscribeComposerSuggestions,
  updateComposerSuggestionSubscription,
} from "./composer-suggestions.ts";
import css from "./ComposerSuggestion.module.css";

const SUGGESTING_HARNESSES = new Set(["codex", "claude-code", "antigravity"]);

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
  const generatesItself = harness?.id === "claude-code";
  const sessionReady =
    open &&
    SUGGESTING_HARNESSES.has(harness?.id ?? "") &&
    local &&
    (connection === undefined || connection?.state === "connected");
  // Keep the Runtime subscription across active Turns: turn/completed reaches
  // the Runtime before the UI can observe running=false, so the subscription
  // must survive the run for completion to trigger generation.
  // Claude Code generates in its own process, whatever the page does meanwhile. Keep a
  // suggestion that arrives while the user types or looks away: it has already been paid for.
  const subscribed = enabled && sessionReady && (generatesItself || (visiblePage && !locked));
  const blocked = !sessionReady || locked || running || submitting;
  const [dismissedTurn, setDismissedTurn] = useState<string | null>(null);

  useEffect(() => {
    setDismissedTurn(null);
  }, [threadId]);

  useEffect(() => {
    return () => clearComposerSuggestion(threadId);
  }, [threadId]);

  useEffect(() => {
    if (!enabled) clearComposerSuggestion(threadId);
  }, [enabled, threadId]);

  useEffect(() => {
    if (running || hasQueuedMessages) clearComposerSuggestion(threadId);
  }, [running, hasQueuedMessages, threadId]);

  useEffect(() => {
    if (!subscribed) return;
    void updateComposerSuggestionSubscription(threadId, "subscribe");
    return () => {
      void updateComposerSuggestionSubscription(threadId, "unsubscribe");
    };
  }, [subscribed, threadId]);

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
