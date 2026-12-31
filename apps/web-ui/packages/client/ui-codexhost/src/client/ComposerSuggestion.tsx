import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  hasCoarsePrimaryPointer,
  IconCloseOutlineRegular,
  SettingsRow,
  Switch,
} from "@deepseek-ai/dsh-client-ui-primitives";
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
  dormant,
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
  // A running Turn needs a subscriber at completion, before the UI sees running=false.
  // Draft edits pause sampling but keep the last result. Claude Code generates in
  // its own process, so continue receiving its results even while typing or away.
  const eligible = enabled && sessionReady && (generatesItself || (visiblePage && !dormant));
  const subscription = !eligible
    ? "unsubscribe"
    : locked && !generatesItself
      ? "pause"
      : "subscribe";
  const blocked = !sessionReady || locked || running || submitting;
  const [dismissedTurn, setDismissedTurn] = useState<string | null>(null);

  useEffect(() => {
    setDismissedTurn(null);
  }, [threadId]);

  useEffect(() => {
    return () => {
      void updateComposerSuggestionSubscription(threadId, "unsubscribe");
    };
  }, [threadId]);

  useEffect(() => {
    if (running || submitting || hasQueuedMessages) clearComposerSuggestion(threadId);
  }, [running, submitting, hasQueuedMessages, threadId]);

  useEffect(() => {
    void updateComposerSuggestionSubscription(threadId, subscription);
  }, [subscription, threadId]);

  const show =
    enabled &&
    !blocked &&
    !menuOpen &&
    visiblePage &&
    suggestion !== undefined &&
    suggestion.sourceTurnId !== dismissedTurn;

  const accept = (text: string): boolean => {
    if (composing() || !composerSuggestionsEnabled()) return false;
    const span = inputActions.captureInsertion("end");
    if (span.start !== 0 || span.end !== 0) return false;
    if (!inputActions.insertText(text, span)) return false;
    clearComposerSuggestion(threadId);
    return true;
  };

  useEffect(() => {
    if (!show || suggestion === undefined) return;
    return bindKeys((key) => {
      if (!show || suggestion === undefined) return false;
      if (key === "Escape") {
        setDismissedTurn(suggestion.sourceTurnId);
        return true;
      }
      return accept(suggestion.text);
    });
  });

  if (!show || suggestion === undefined) return null;
  const touch = hasCoarsePrimaryPointer();
  return (
    <div
      className={touch ? `${css.ghost} ${css.touch}` : css.ghost}
      data-composer-suggestion=""
      role="status"
      dir="auto"
      title={touch ? undefined : t("suggestion.hint")}
    >
      <span className={css.text}>{suggestion.text}</span>
      {touch ? (
        <span className={css.actions}>
          <button
            type="button"
            className={css.accept}
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => {
              accept(suggestion.text);
            }}
          >
            {t("suggestion.accept")}
          </button>
          <button
            type="button"
            className={css.dismiss}
            aria-label={t("suggestion.dismiss")}
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => {
              setDismissedTurn(suggestion.sourceTurnId);
            }}
          >
            <IconCloseOutlineRegular size={14} />
          </button>
        </span>
      ) : null}
    </div>
  );
}
