import { useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { preferenceRowStyles, Switch } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsRuntime, PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import {
  canUseSuggestion,
  requestSuggestion,
  setSuggestionsEnabled,
  subscribeSuggestions,
  suggestionsEnabled,
  type Ready,
} from "./composer-suggestions.ts";
import css from "./ComposerSuggestion.module.css";

type Props = PropsRuntime<"conversation.input.suggestion"> & PropsLocale<"codexhostImport">;

export function SuggestionSetting({
  t,
}: PropsRuntime<"settings.general.item"> & PropsLocale<"codexhostImport">): ReactNode {
  const enabled = useSyncExternalStore(subscribeSuggestions, suggestionsEnabled);
  return (
    <div className={preferenceRowStyles.row}>
      <div className={css.settingText}>
        <div className={preferenceRowStyles.title}>{t("suggestion.title")}</div>
        <div className={preferenceRowStyles.description}>{t("suggestion.description")}</div>
      </div>
      <Switch label={t("suggestion.title")} checked={enabled} onChange={setSuggestionsEnabled} />
    </div>
  );
}

export function ComposerSuggestion(props: Props): ReactNode {
  const enabled = useSyncExternalStore(subscribeSuggestions, suggestionsEnabled);
  const harness = props.useProjection("harnessIdentity");
  const available = props.useSession((s) => s.openState === "open" && !s.removed && !s.blank);
  if (!enabled || !available || harness?.id !== "codex") return null;
  return <Suggestion key={props.sessionId} {...props} />;
}

function Suggestion({
  t,
  sessionId: threadId,
  useSession,
  useProjection,
  useInput,
  inputActions,
  locked,
  composing,
  bindKeys,
}: Props) {
  const running = useSession((s) => s.running);
  const submitting = useSession((s) => s.pendingSubmissions.length > 0 || s.awaitingFirstTurn);
  const connection = useProjection("nativeConnection");
  const hasOccurrences = useInput((s) => s.occurrences.length > 0);
  const blocked =
    locked ||
    hasOccurrences ||
    submitting ||
    (connection !== undefined && connection?.state !== "connected");
  const wasRunning = useRef(false);
  const task = useRef<AbortController | undefined>(undefined);
  const [visible, setVisible] = useState<Ready>();
  const [checking, setChecking] = useState(false);

  useLayoutEffect(() => {
    const finished = wasRunning.current && !running;
    wasRunning.current = running;
    setVisible(undefined);
    setChecking(false);
    if (!finished || blocked || document.hidden || composing()) return;

    const request = new AbortController();
    task.current = request;
    const { signal } = request;
    const active = () =>
      !signal.aborted && !document.hidden && !composing() && suggestionsEnabled();

    async function load() {
      const status = () => requestSuggestion({ threadId, action: "status" }, signal);
      let value = await status();
      if (!active() || !("scope" in value)) return;
      const { scope, sourceTurnId } = value;
      if (value.status === "idle") {
        value = await requestSuggestion(
          { threadId, action: "generate", scope, sourceTurnId },
          signal,
        );
      }
      // Another tab can own the sample. Only observe its result, never retry generation.
      for (let i = 0; value.status === "pending" && i < 30 && active(); i++) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        if (!active()) return;
        value = await status();
      }
      if (
        active() &&
        value.status === "ready" &&
        value.scope === scope &&
        value.sourceTurnId === sourceTurnId
      )
        setVisible(value);
    }
    const hide = () => {
      if (document.hidden) {
        request.abort();
        setVisible(undefined);
      }
    };
    document.addEventListener("visibilitychange", hide);
    void load();
    return () => {
      document.removeEventListener("visibilitychange", hide);
      request.abort();
      task.current = undefined;
    };
  }, [running, blocked, threadId, composing]);

  function dismiss() {
    task.current?.abort();
    setVisible(undefined);
  }

  async function adopt(suggestion: Ready) {
    const signal = task.current?.signal;
    if (
      !signal ||
      signal.aborted ||
      checking ||
      composing() ||
      document.hidden ||
      !suggestionsEnabled()
    )
      return;
    const span = inputActions.captureInsertion("end");
    if (span.start !== 0 || span.end !== 0) return;
    setChecking(true);
    const confirmed = await requestSuggestion({ threadId, action: "status" }, signal);
    if (signal.aborted) return;
    setChecking(false);
    if (
      !composing() &&
      !document.hidden &&
      suggestionsEnabled() &&
      canUseSuggestion(suggestion, confirmed)
    ) {
      inputActions.insertText(suggestion.text, span);
    }
    dismiss();
  }

  useLayoutEffect(() =>
    bindKeys((key) => {
      if (!visible || running || blocked || composing()) return false;
      if (key === "Escape") dismiss();
      else void adopt(visible);
      return true;
    }),
  );

  if (!visible || running || blocked) return null;
  return (
    <div className={css.ghost} data-composer-suggestion="">
      <span role="status" dir="auto">
        {visible.text}
      </span>{" "}
      <button
        type="button"
        aria-label={t("suggestion.adopt")}
        aria-keyshortcuts="Tab"
        className={css.accept}
        disabled={checking}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => void adopt(visible)}
      >
        <kbd>Tab</kbd>
        <span>{t("suggestion.touch")}</span>
      </button>
    </div>
  );
}
