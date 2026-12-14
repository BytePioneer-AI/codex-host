import {
  useEffect,
  useLayoutEffect,
  useState,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import type { ComposerSuggestion as Result } from "@codexhost/shared-contracts";
import { Menu, Tooltip } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsRuntime, PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import {
  canUseSuggestion,
  readMode,
  requestSuggestion,
  setMode,
  subscribeMode,
} from "./composer-suggestions.ts";
import css from "./ComposerSuggestion.module.css";

type Props = PropsRuntime<"conversation.input.suggestion"> & PropsLocale<"codexhostImport">;

export function ComposerSuggestion(props: Props): ReactNode {
  const harness = props.useProjection("harnessIdentity");
  const available = props.useSession((s) => s.openState === "open" && !s.removed && !s.blank);
  if (!available || harness?.id !== "codex") return null;
  return <Suggestion key={props.sessionId} {...props} />;
}

function Suggestion({
  t,
  sessionId: threadId,
  useSession,
  useProjection,
  useInput,
  inputActions,
  panel,
  locked,
  composing,
  bindKeys,
}: Props) {
  const mode = useSyncExternalStore(subscribeMode, readMode);
  const [menu, setMenu] = useState(false);
  const [result, setResult] = useState<Result>();
  const [hidden, setHidden] = useState(false);
  const [pending, setPending] = useState<"load" | "adopt">();
  const running = useSession((s) => s.running);
  const submitting = useSession((s) => s.pendingSubmissions.length > 0 || s.awaitingFirstTurn);
  const connection = useProjection("nativeConnection");
  const hasDraft = useInput((s) => s.draft !== "" || s.occurrences.length > 0);
  const blocked =
    locked ||
    running ||
    submitting ||
    (connection !== undefined && connection?.state !== "connected");
  const current = useRef({ blocked, hasDraft });
  const task = useRef<AbortController>();
  const previousRunning = useRef(false);
  const attempted = useRef<string>();

  useLayoutEffect(() => {
    current.current = { blocked, hasDraft };
  }, [blocked, hasDraft]);
  useLayoutEffect(() => {
    if (running || mode === "off") {
      setResult(undefined);
      setHidden(false);
    }
    setPending(undefined);
    return () => {
      task.current?.abort();
      task.current = undefined;
    };
  }, [running, mode]);

  function available(empty: boolean) {
    return (
      !current.current.blocked &&
      (!empty || !current.current.hasDraft) &&
      !document.hidden &&
      !composing() &&
      panel.isConnected
    );
  }

  async function load(kind: "manual" | "auto" | "retry") {
    if (task.current || !available(kind === "auto") || mode === "off") return;
    const request = new AbortController();
    task.current = request;
    const { signal } = request;
    const status = () => requestSuggestion({ threadId, action: "status" }, signal);
    setPending("load");
    setHidden(false);
    try {
      let next: Result;
      if (kind === "retry" && (result?.status === "failed" || result?.status === "skipped")) {
        next = await requestSuggestion(
          {
            threadId,
            action: "retry",
            sourceTurnId: result.sourceTurnId,
            scope: result.scope,
            revision: result.revision,
          },
          signal,
        );
      } else {
        next = await status();
        if (signal.aborted || !available(kind === "auto")) return;
        if (next.status === "idle") {
          if (kind === "auto" && attempted.current === next.scope) return;
          attempted.current = next.scope;
          next = await requestSuggestion(
            { threadId, action: "generate", sourceTurnId: next.sourceTurnId, scope: next.scope },
            signal,
          );
        }
      }
      // Another tab may already be generating. Observe that request without repeating it.
      for (let i = 0; next.status === "pending" && i < 30 && !signal.aborted; i++) {
        const scope = next.scope;
        await new Promise((resolve) => setTimeout(resolve, 2000));
        if (signal.aborted || document.hidden) return;
        next = await status();
        if ("scope" in next && next.scope !== scope) next = { status: "stale" };
      }
      if (!signal.aborted)
        setResult(
          next.status === "pending" || next.status === "idle" ? { status: "unavailable" } : next,
        );
    } finally {
      if (task.current === request) {
        task.current = undefined;
        setPending(undefined);
      }
    }
  }

  useEffect(() => {
    const finished = previousRunning.current && !running;
    previousRunning.current = running;
    if (finished && mode === "auto") void load("auto");
  }, [running, mode]);

  async function adopt() {
    if (result?.status !== "ready" || task.current || !available(true)) return;
    const span = inputActions.captureInsertion("end");
    if (span.start !== 0 || span.end !== 0) return;
    const request = new AbortController();
    task.current = request;
    setPending("adopt");
    try {
      const confirmed = await requestSuggestion({ threadId, action: "status" }, request.signal);
      if (request.signal.aborted || !available(true)) return;
      if (!canUseSuggestion(result, confirmed)) {
        setResult({ status: confirmed.status === "unavailable" ? "unavailable" : "stale" });
        return;
      }
      if (inputActions.insertText(result.text, span)) setHidden(true);
    } finally {
      if (task.current === request) {
        task.current = undefined;
        setPending(undefined);
      }
    }
  }

  const show = mode !== "off" && !hidden && !blocked && (result !== undefined || !!pending);
  useLayoutEffect(() =>
    bindKeys((key) => {
      if (!show || pending || menu || !result || !available(false)) return false;
      if (key === "Escape") {
        setHidden(true);
        return true;
      }
      if (hasDraft || result.status !== "ready") return false;
      void adopt();
      return true;
    }),
  );

  const canRetry = result?.status === "failed" || result?.status === "skipped";
  const label =
    mode === "off"
      ? t("suggestion.settings")
      : hidden && result
        ? t("suggestion.restore")
        : result?.status === "ready"
          ? t("suggestion.hide")
          : canRetry
            ? t("suggestion.retry")
            : t("suggestion.get");
  function toggle() {
    if (mode === "off") setMenu(!menu);
    else if (hidden && result) setHidden(false);
    else if (result?.status === "ready") setHidden(true);
    else void load(canRetry ? "retry" : "manual");
  }
  const status =
    pending === "load"
      ? t("suggestion.waiting")
      : result?.status === "ready"
        ? result.text
        : result?.status === "skipped"
          ? t("suggestion.skipped")
          : result?.status === "busy"
            ? t("suggestion.busy")
            : result?.status === "failed"
              ? t("suggestion.failed")
              : result?.status === "unsupported"
                ? t("suggestion.unsupported")
                : result?.status === "stale"
                  ? t("suggestion.stale")
                  : result?.status === "empty" || result?.status === "stopped"
                    ? t("suggestion.stopped")
                    : t("suggestion.unavailable");

  return (
    <>
      <div className={css.controls} data-suggestion-mode={mode}>
        <Tooltip portal side="top" label={label} delayMs={500}>
          <button
            type="button"
            className={css.bulb}
            aria-label={label}
            aria-expanded={show}
            disabled={mode !== "off" && (blocked || !!pending)}
            onMouseDown={(e) => e.preventDefault()}
            onClick={toggle}
          >
            <svg
              width="19"
              height="19"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              aria-hidden="true"
            >
              <path d="M9 17v-1.3c0-2.1-3.7-3-3.7-7a6.7 6.7 0 1 1 13.4 0c0 4-3.7 4.9-3.7 7V17H9zm1 3h4m-3 2h2" />
            </svg>
          </button>
        </Tooltip>
        <Menu
          listClassName={css.settings}
          portal
          side="top"
          open={menu}
          autoFocus
          selectedId={mode}
          onClose={() => setMenu(false)}
          items={[
            { type: "label", id: "mode", text: t("suggestion.mode") },
            { id: "manual", label: t("suggestion.manual"), role: "menuitemradio" },
            { id: "auto", label: t("suggestion.auto"), role: "menuitemradio" },
            { id: "off", label: t("suggestion.off"), role: "menuitemradio" },
          ]}
          onSelect={(id) => {
            if (id === "manual" || id === "auto" || id === "off") setMode(id);
            setMenu(false);
          }}
          anchor={
            <button
              type="button"
              className={css.options}
              aria-label={t("suggestion.settings")}
              aria-haspopup="menu"
              aria-expanded={menu}
              onClick={() => setMenu(!menu)}
            >
              <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                <path
                  d="m2 4 4 4 4-4"
                  fill="none"
                  stroke="currentColor"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth="1.5"
                />
              </svg>
            </button>
          }
        />
      </div>
      {show &&
        createPortal(
          <section className={css.card} aria-label={t("suggestion.title")}>
            <div className={css.body} role="status">
              <div className={css.title}>{t("suggestion.title")}</div>
              <div className={css.text}>{status}</div>
              {result?.status === "ready" && hasDraft && (
                <span className={css.note}>{t("suggestion.draft")}</span>
              )}
            </div>
            {pending !== "load" && result?.status === "ready" && (
              <button
                type="button"
                className={css.apply}
                disabled={hasDraft || !!pending}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => void adopt()}
              >
                {pending === "adopt" ? t("suggestion.checking") : t("suggestion.adopt")}
                {!pending && <kbd>Tab</kbd>}
              </button>
            )}
            {!pending && canRetry && (
              <button type="button" className={css.apply} onClick={() => void load("retry")}>
                {t("suggestion.retry")}
              </button>
            )}
            <button
              type="button"
              aria-label={t("suggestion.hide")}
              className={css.hide}
              disabled={pending === "adopt"}
              onClick={() => setHidden(true)}
            >
              <svg
                width="16"
                height="16"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeLinecap="round"
                strokeWidth="1.5"
                aria-hidden="true"
              >
                <path d="m4 4 8 8m0-8-8 8" />
              </svg>
            </button>
          </section>,
          panel,
        )}
    </>
  );
}
