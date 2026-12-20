import { useEffect, useRef, useState, type ReactNode } from "react";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import { codexNextMessageApi } from "./api.ts";
import css from "./CodexNextMessageSuggestion.module.css";

type Props = PropsRuntime<"conversation.input.notice"> & PropsLocale<"codexhostImport">;

interface Suggestion {
  readonly text: string;
  readonly revision: number;
  readonly sessionId: string;
}

/** Shows Kettu-style next-message predictions for official Codex only. */
export function CodexNextMessageSuggestion({
  sessionId,
  useInput,
  useProjection,
  useSession,
  inputActions,
  t,
}: Props): ReactNode {
  const draft = useInput((state) => state.draft) ?? "";
  const draftRevision = useInput((state) => state.draftRev) ?? 0;
  const running = useSession((session) => session.running) ?? false;
  const harness = useProjection("harnessIdentity");
  const codex = harness?.id === "codex";
  const [suggestion, setSuggestion] = useState<Suggestion | null>(null);
  const draftRef = useRef(draft);
  const revisionRef = useRef(draftRevision);
  const requestRef = useRef<AbortController | null>(null);
  const requestSequence = useRef(0);
  const previousRunning = useRef(running);
  const rootRef = useRef<HTMLDivElement | null>(null);

  draftRef.current = draft;
  revisionRef.current = draftRevision;

  useEffect(() => {
    const root = rootRef.current;
    const card = root?.closest<HTMLElement>("[data-composer-card]");
    const input = card?.querySelector<HTMLElement>('[contenteditable="true"]');
    const placeholder = card?.querySelector<HTMLElement>("[data-composer-placeholder]");
    if (suggestion === null || draft !== "" || input === null || input === undefined) return;
    const previousHint = input.style.getPropertyValue("--dsh-composer-hint");
    const previousPlaceholderVisibility = placeholder?.style.visibility;
    input.style.setProperty("--dsh-composer-hint", JSON.stringify(suggestion.text));
    input.dataset.codexNextMessage = "";
    if (placeholder !== null && placeholder !== undefined) placeholder.style.visibility = "hidden";
    return () => {
      if (previousHint) input.style.setProperty("--dsh-composer-hint", previousHint);
      else input.style.removeProperty("--dsh-composer-hint");
      delete input.dataset.codexNextMessage;
      if (placeholder !== null && placeholder !== undefined) {
        placeholder.style.visibility = previousPlaceholderVisibility ?? "";
      }
    };
  }, [draft, suggestion]);

  const clear = (): void => {
    requestRef.current?.abort();
    requestRef.current = null;
    setSuggestion(null);
  };

  const accept = (): void => {
    const current = suggestion;
    if (
      current === null ||
      current.sessionId !== sessionId ||
      draftRef.current !== "" ||
      revisionRef.current !== current.revision
    )
      return;
    const span = inputActions.captureInsertion("end");
    if (!inputActions.insertText(current.text, span)) return;
    requestRef.current?.abort();
    requestRef.current = null;
    setSuggestion(null);
    inputActions.focus?.("end");
  };

  useEffect(() => {
    if (suggestion !== null && suggestion.sessionId !== sessionId) {
      clear();
      return;
    }
    if (sessionId === undefined || !codex || running || draft !== "") {
      if (draft !== "" || running || !codex) clear();
    }
  }, [codex, draft, running, sessionId]);

  useEffect(() => {
    const wasRunning = previousRunning.current;
    previousRunning.current = running;
    if (
      !wasRunning ||
      running ||
      sessionId === undefined ||
      !codex ||
      draft !== "" ||
      suggestion !== null
    )
      return;
    const controller = new AbortController();
    requestRef.current?.abort();
    requestRef.current = controller;
    const sequence = ++requestSequence.current;
    const requestRevision = draftRevision;
    void codexNextMessageApi
      .sample(sessionId, controller.signal)
      .then((result) => {
        if (
          controller.signal.aborted ||
          sequence !== requestSequence.current ||
          !result.supported ||
          result.text === null ||
          draftRef.current !== "" ||
          revisionRef.current !== requestRevision
        )
          return;
        setSuggestion({ text: result.text, revision: requestRevision, sessionId });
      })
      .catch(() => {
        // Suggestions are opportunistic and must never surface as a chat error.
      });
    return () => controller.abort();
  }, [codex, draft, draftRevision, running, sessionId, suggestion]);

  useEffect(() => {
    if (suggestion === null) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (
        event.key !== "Tab" ||
        event.shiftKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        draftRef.current !== ""
      )
        return;
      const target = event.target;
      if (
        !(target instanceof HTMLElement) ||
        target.closest("[data-composer-card]") === null ||
        target.closest('[contenteditable="true"]') === null
      )
        return;
      event.preventDefault();
      accept();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [suggestion]);

  return (
    <div ref={rootRef} className={css.root}>
      {suggestion !== null &&
        sessionId !== undefined &&
        suggestion.sessionId === sessionId &&
        codex &&
        draft === "" && (
          <div className={css.notice} role="status" aria-live="polite">
            <button
              type="button"
              className={css.suggestion}
              aria-label={t("nextMessage.accept")}
              onPointerDown={(event) => event.preventDefault()}
              onClick={accept}
            >
              {suggestion.text}
            </button>
            <span className={css.hint}>{t("nextMessage.tabHint")}</span>
          </div>
        )}
    </div>
  );
}
