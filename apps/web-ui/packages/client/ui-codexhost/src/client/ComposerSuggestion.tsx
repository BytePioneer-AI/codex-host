import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type {
  InputTriggerCandidate,
  InputTriggerServiceContract,
} from "@deepseek-ai/dsh-client-ui-input-trigger/client";
import {
  IconSparkleRegular,
  preferenceRowStyles,
  rankByName,
  Switch,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsRuntime, PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import {
  canUseSuggestion,
  requestSuggestion,
  setSuggestionsEnabled,
  suggestionRequest,
  subscribeSuggestions,
  suggestionsEnabled,
  type Ready,
} from "./composer-suggestions.ts";
import css from "./ComposerSuggestion.module.css";

type Props = PropsRuntime<"conversation.input.suggestion"> &
  PropsLocale<"codexhostImport"> & {
    registerSource: InputTriggerServiceContract["registerSource"];
  };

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
  menuOpen,
  registerSource,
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

  const sourceId = useId();
  const picked = useRef(false);
  const menuShown = useRef(menuOpen);
  const [notice, setNotice] = useState<"waiting" | "missing">();

  useLayoutEffect(() => {
    if (running || blocked) return;
    const eligible = (id: string) =>
      id === threadId && !document.hidden && !composing() && suggestionsEnabled();
    return registerSource({
      trigger: "/",
      name: `composer-suggestion:${sourceId}`,
      launcher: "command",
      launcherOrder: 1,
      showGroupTitle: false,
      candidates: async (session, request) => {
        if (request.launcher !== "command" || !eligible(session.sessionId)) return [];
        const items: InputTriggerCandidate[] = [
          {
            name: "composer-suggestion",
            autoHighlight: false,
            label: t("suggestion.fetch"),
            description: t("suggestion.cost"),
            showAlias: false,
            icon: IconSparkleRegular,
          },
        ];
        return rankByName(items, request.query);
      },
      onPick: ({ session }) => {
        // The launcher closes after onPick. Wait for the empty editor to be active again.
        picked.current = eligible(session.sessionId);
        return "handled";
      },
    });
  }, [blocked, composing, registerSource, running, sourceId, t, threadId]);

  // The source owns the suggestion and its adoption signal. The menu only hides it.
  useLayoutEffect(() => {
    setVisible(undefined);
    setChecking(false);
    setNotice(undefined);
    return () => {
      task.current?.abort();
      task.current = undefined;
    };
  }, [running, blocked, threadId, composing]);

  useLayoutEffect(() => {
    menuShown.current = menuOpen;
    const finished = wasRunning.current && !running;
    wasRunning.current = running;
    const manual = picked.current;
    picked.current = false;
    if ((!finished && !manual) || running || blocked || menuOpen || document.hidden || composing())
      return;
    if (visible) return;

    task.current?.abort();
    const request = new AbortController();
    task.current = request;
    const { signal } = request;
    const active = () =>
      !signal.aborted && !document.hidden && !composing() && suggestionsEnabled();

    async function load(): Promise<Ready | undefined> {
      const status = () => requestSuggestion({ threadId, action: "status" }, signal);
      let value = await status();
      if (!active() || !("scope" in value)) return;
      const { scope, sourceTurnId } = value;
      const next = suggestionRequest(threadId, value, manual);
      if (next) value = await requestSuggestion(next, signal);
      // Another tab can own the sample. Only observe its result, never retry generation.
      for (let i = 0; value.status === "pending" && i < 30 && active(); i++) {
        if (value.scope !== scope || value.sourceTurnId !== sourceTurnId) return;
        await new Promise((resolve) => setTimeout(resolve, 2000));
        if (!active()) return;
        value = await status();
      }
      if (value.status === "ready" && value.scope === scope && value.sourceTurnId === sourceTurnId)
        return value;
    }
    const hide = () => {
      if (document.hidden) {
        request.abort();
        setVisible(undefined);
        setNotice(undefined);
      }
    };
    document.addEventListener("visibilitychange", hide, { signal });
    if (manual) setNotice("waiting");
    void load().then((value) => {
      if (signal.aborted) return;
      setNotice(undefined);
      if (!active()) return;
      if (value) setVisible(value);
      else if (manual) {
        setNotice("missing");
        const timer = setTimeout(() => setNotice(undefined), 3000);
        signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
      }
    });
  }, [running, blocked, menuOpen, threadId, composing, visible]);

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
    if (menuShown.current) return;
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
      if (!visible || running || blocked || menuOpen || composing()) return false;
      if (key === "Escape") dismiss();
      else void adopt(visible);
      return true;
    }),
  );

  if (running || blocked || menuOpen) return null;
  if (notice)
    return (
      <div className={css.ghost} data-composer-suggestion="" role="status">
        {notice === "waiting" ? t("suggestion.waiting") : t("suggestion.missing")}
      </div>
    );
  if (!visible) return null;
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
