import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FocusEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import {
  Button,
  hasCoarsePrimaryPointer,
  IconCheckOutlineRegular,
  IconChevronDownOutlineRegular,
  IconChevronLeftOutlineRegular,
  IconChevronRightOutlineRegular,
  IconChevronUpOutlineRegular,
  IconCloseOutlineRegular,
  IconEditOutlineRegular,
  MarkdownText,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  approvalReviewOf,
  planReviewOf,
  type QuestionAnswer,
  type QuestionCardSnapshot,
  type QuestionComposerProps,
} from "./contract/slots.ts";
import type { PendingQuestion } from "./contract/slots.ts";
import type { QuestionDraftAnswer, QuestionDraftProgress } from "./draft-store.ts";
import { ApprovalReviewPanel } from "./ApprovalReviewPanel.tsx";
import { PlanReviewPanel } from "./PlanReviewPanel.tsx";
import css from "./QuestionComposer.module.css";

/**
 * Displayed feedback: validation feedback is stored as a dictionary KEY and
 * translated at render, so already-shown feedback follows a locale switch;
 * runtime failure messages (finished strings from the wire) pass through
 * verbatim.
 */
type Feedback =
  | {
      key:
        | "error.incomplete"
        | "error.unanswered"
        | "error.unavailable"
        | "error.resubmit"
        | "status.sent";
    }
  | { text: string };

/** A removed card can remain mounted until the composer seat updates. */
const REMOVED_CARD: QuestionCardSnapshot = {
  state: "open",
  waitState: "counting",
  countdown: undefined,
  channel: "none",
  submitting: false,
  closed: true,
};

/**
 * Split the conventional recommendation suffix without changing the answer value.
 * @param label - Original option label returned if selected.
 * @returns Display label plus recommendation state.
 */
export function parseRecommendedLabel(label: string): { label: string; recommended: boolean } {
  const suffix = /\s*(?:\((?:recommended|推荐)\)|（(?:recommended|推荐)）)\s*$/i;
  return suffix.test(label)
    ? { label: label.replace(suffix, ""), recommended: true }
    : { label, recommended: false };
}

/** Only a marked first choice is an implicit draft; the user still submits it. */
function recommendedFirstOption(
  question: PendingQuestion["questions"][number],
): string | undefined {
  const label = question.options?.[0]?.label;
  return label !== undefined && parseRecommendedLabel(label).recommended ? label : undefined;
}

/** Accept persisted progress only when it still describes this question batch. */
function isQuestionDraftProgress(
  value: unknown,
  questionCount: number,
): value is QuestionDraftProgress {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const progress = value as Record<string, unknown>;
  if (
    typeof progress.index !== "number" ||
    !Number.isInteger(progress.index) ||
    progress.index < 0 ||
    progress.index >= questionCount ||
    !Array.isArray(progress.drafts) ||
    progress.drafts.length !== questionCount ||
    (progress.wait !== undefined && progress.wait !== "editing" && progress.wait !== "waiting")
  )
    return false;
  return progress.drafts.every((item: unknown) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return false;
    const draft = item as Record<string, unknown>;
    return (
      Array.isArray(draft.selected) &&
      draft.selected.every((label: unknown) => typeof label === "string") &&
      typeof draft.custom === "string" &&
      typeof draft.skipped === "boolean"
    );
  });
}

/** Return whether a text-field key event belongs to an active IME composition. */
function isComposing(event: KeyboardEvent<HTMLTextAreaElement>): boolean {
  // keyCode 229 is the legacy IME-composition signal engines emit without isComposing.
  return event.nativeEvent.isComposing || Reflect.get(event.nativeEvent, "keyCode") === 229;
}

/** The free-text answer field shared by both question variants. */
interface AnswerFieldProps {
  /** Visual variant: the custom row's inline column or the optionless question's framed block. */
  variant: "inline" | "block";
  /** Current draft text. */
  value: string;
  /** Empty-field prompt. */
  placeholder: string;
  /** Whether a submission in flight has frozen the field. */
  disabled: boolean;
  /** Whether this field takes focus on mount. */
  autoFocus?: boolean;
  /** Called when the field takes focus. */
  onFocus?: () => void;
  /** Called with each edit of the draft. */
  onChange: (event: ChangeEvent<HTMLTextAreaElement>) => void;
  /** Called with each key press, before the browser's own handling. */
  onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
}

/**
 * Auto-growing free-text answer: a textarea, so a long answer soft-wraps and
 * Shift+Enter breaks a line, over a hidden mirror that owns the height.
 *
 * The mirror renders the draft plus a trailing newline in normal flow and so
 * sizes the grid row (counting rows by '\n' cannot see soft wraps); the
 * textarea shares that one cell and stretches to it, and `rows={1}` keeps the
 * control's own intrinsic height out of the row sizing so the mirror alone
 * decides. Past the mirror's cap the textarea scrolls itself — it is the only
 * scrollport in the stack, there being no second glyph layer to keep aligned.
 * Mirror and textarea MUST share font, line-height, padding and wrapping rules
 * or the two heights diverge.
 *
 * @param props - visual variant, draft text, and the field's event handlers.
 * @returns The mirrored auto-growing field.
 */
function AnswerField(props: AnswerFieldProps) {
  return (
    <div
      className={clsx(css.field, props.variant === "inline" ? css.customInline : css.customBlock)}
    >
      <div aria-hidden className={css.fieldMirror}>{`${props.value}\n`}</div>
      <textarea
        autoFocus={props.autoFocus}
        className={css.fieldInput}
        value={props.value}
        disabled={props.disabled}
        rows={1}
        placeholder={props.placeholder}
        onFocus={props.onFocus}
        onChange={props.onChange}
        onKeyDown={props.onKeyDown}
      />
    </div>
  );
}

/**
 * Composer takeover router. Generic-question drafts live in this entry's
 * Session-scoped Slot store, keyed by the pending carrier, so a strict Session
 * entry remount restores the same request without exposing it to another one.
 *
 * One takeover, two presentations: a request that declares a presentation intent this
 * package renders uses that presentation (a plan review is one decision over one
 * plan, not a question set), and every other request takes the generic flow.
 * The routing lives here, at the one entry that owns the composer seat, so
 * neither presentation can claim a request the other is already rendering.
 *
 * @param props - the selector-matched pending question carrier plus the framework standard kit.
 * @returns The question flow, or the intent's own surface, for this request.
 */
export function QuestionComposer(props: QuestionComposerProps) {
  const question = props.matched;
  const cards = props.useQuestionList((list) => list);
  const activeIndex = cards.findIndex((card) => card.key === question.key);
  const review = useMemo(() => planReviewOf(question.questions), [question]);
  const approval = useMemo(() => approvalReviewOf(question.questions), [question]);
  let content: ReactNode;
  if (review !== undefined) {
    content = (
      <PlanReviewPanel
        key={question.key}
        pending={question}
        review={review}
        t={props.t}
        renderSlot={props.renderSlot}
      />
    );
  } else if (approval !== undefined) {
    content = (
      <ApprovalReviewPanel key={question.key} pending={question} review={approval} t={props.t} />
    );
  } else {
    content = (
      <QuestionFlow
        key={question.key}
        pending={question}
        t={props.t}
        useStore={props.useStore}
        useQuestionCard={props.useQuestionCard}
        actions={props.actions}
      />
    );
  }
  const showSwitcher = question.review === undefined && activeIndex >= 0 && cards.length > 1;
  const previous = showSwitcher ? cards[activeIndex - 1] : undefined;
  const next = showSwitcher ? cards[activeIndex + 1] : undefined;
  return (
    <>
      {showSwitcher && (
        <div className={css.switcher} role="group" aria-label={props.t("switcher.label")}>
          <button
            type="button"
            className={css.iconButton}
            aria-label={props.t("switcher.prev")}
            disabled={previous === undefined}
            onClick={() => {
              if (previous !== undefined) props.activateQuestion(previous.key);
            }}
          >
            <IconChevronLeftOutlineRegular size={14} />
          </button>
          <span className={css.switcherProgress} aria-live="polite">
            {props.t("switcher.position", {
              current: activeIndex + 1,
              total: cards.length,
            })}
          </span>
          <button
            type="button"
            className={css.iconButton}
            aria-label={props.t("switcher.next")}
            disabled={next === undefined}
            onClick={() => {
              if (next !== undefined) props.activateQuestion(next.key);
            }}
          >
            <IconChevronRightOutlineRegular size={14} />
          </button>
        </div>
      )}
      {content}
    </>
  );
}

type QuestionFlowProps = { pending: PendingQuestion } & Pick<
  QuestionComposerProps,
  "t" | "useStore" | "useQuestionCard" | "actions"
>;

function QuestionFlow({ pending, t, useStore, useQuestionCard, actions }: QuestionFlowProps) {
  const questions = pending.questions;
  // A read-only card built from a settled call's transcript: the same panel
  // over the recorded answers, with nothing left to submit.
  const review = pending.review;
  const markdownLabels = useMemo(
    () => ({
      code: {
        copyLabel: t("copy"),
        copiedLabel: t("copied"),
        toolbarLabels: {
          codeLabel: t("codeBlock.title"),
          wrapLabel: t("codeBlock.wrap"),
          unwrapLabel: t("codeBlock.unwrap"),
        },
      },
      footnotes: t("markdown.footnotes"),
      mermaid: {
        expand: t("markdown.mermaid.expand"),
        close: t("markdown.mermaid.close"),
        zoomIn: t("markdown.mermaid.zoomIn"),
        zoomOut: t("markdown.mermaid.zoomOut"),
        fit: t("markdown.mermaid.fit"),
        download: t("markdown.mermaid.download"),
        downloading: t("markdown.mermaid.downloading"),
        downloadFailed: t("markdown.mermaid.downloadFailed"),
        diagram: t("markdown.mermaid.diagram"),
        source: t("markdown.mermaid.source"),
        failed: t("markdown.mermaid.failed"),
      },
    }),
    [t],
  );
  const initialDrafts = useMemo<QuestionDraftAnswer[]>(() => {
    // Recorded answers echo the question ids rather than their order.
    const recorded = new Map((review ?? []).map((answer) => [answer.id, answer]));
    return questions.map((item) => {
      const answer = recorded.get(item.id);
      const custom = answer?.custom ?? "";
      const recommended = review === undefined ? recommendedFirstOption(item) : undefined;
      return {
        selected:
          answer === undefined && recommended !== undefined
            ? [recommended]
            : [...(answer?.selected ?? [])],
        custom,
        // A recorded answer with no selection and no custom text was skipped.
        skipped: answer !== undefined && answer.selected.length === 0 && custom === "",
      };
    });
  }, [questions, review]);
  const stored = useStore((state) => state.progressByRequest[pending.key]);
  const validStored = isQuestionDraftProgress(stored, questions.length) ? stored : undefined;
  // A review card renders the record itself, so a draft its live card left
  // behind can never surface as an answer; only the page position is restored.
  const storedProgress = review === undefined ? validStored : undefined;
  const index = validStored?.index ?? 0;
  const prevIndexRef = useRef(index);
  const stepDirRef = useRef<"initial" | "next" | "prev">("initial");
  if (prevIndexRef.current !== index) {
    stepDirRef.current = index > prevIndexRef.current ? "next" : "prev";
    prevIndexRef.current = index;
  }
  const stepDir = stepDirRef.current;
  const drafts = storedProgress?.drafts ?? initialDrafts;
  const restoredWait =
    storedProgress?.wait ??
    (storedProgress?.drafts.some(
      (item, itemIndex) =>
        item.selected.length !== initialDrafts[itemIndex]?.selected.length ||
        item.selected.some(
          (label, labelIndex) => label !== initialDrafts[itemIndex]?.selected[labelIndex],
        ) ||
        item.custom !== "" ||
        item.skipped,
    ) === true
      ? "editing"
      : undefined);
  const [busy, setBusy] = useState<"answer" | "cancel" | null>(null);
  const [error, setError] = useState<Feedback | null>(null);
  const card = useQuestionCard(pending.key, (snapshot) => snapshot ?? REMOVED_CARD);
  const canSubmit = card.channel !== "none";
  // An answer submission belongs to the request, so it stays in flight across a
  // card switch that unmounts this panel; local busy only covers cancelling.
  const submitting = card.submitting || busy === "answer";
  // The answer surface freezes while a submission is in flight, and for good on
  // a review card: its call has already settled. Submission/cancel busy state
  // also freezes pane actions (close, collapse, pager), but a review card only
  // freezes its answer surface.
  const busyLocked = submitting || busy === "cancel";
  const answerLocked = busyLocked || review !== undefined;
  // A waterfall submission is only "sent": the gateway drops an outcome that
  // arrives after another Client settled the event, without telling anyone.
  // The draft therefore survives until the projection closes the card, and a
  // card that flips to continued while a submission is in flight re-arms the
  // controls so the same draft can go through the Remote path.
  const sentVia = useRef<"waterfall" | null>(null);
  useEffect(() => {
    if (sentVia.current !== "waterfall" || card.state !== "continued") return;
    sentVia.current = null;
    setBusy(null);
    setError({ key: "error.resubmit" });
  }, [card.state]);
  useEffect(() => {
    if (card.closed) actions.clear(pending.key);
  }, [actions, card.closed, pending.key]);
  useEffect(() => {
    actions.prune(pending.liveKeys());
  }, [actions, pending]);
  const waitDisposition = useRef<"editing" | "waiting" | undefined>(restoredWait);
  useEffect(() => {
    if (waitDisposition.current === "waiting") pending.takeTime();
    if (waitDisposition.current === "editing") pending.engage();
  }, [pending]);
  // The countdown belongs to the carrier, not to this component: the user can
  // close the panel and reopen it from the tool call row, and a timer that died
  // with the mount would leave the tool call waiting past its deadline.
  const countdown = card.countdown;
  // Collapsed to the header strip so the conversation above stays readable
  // while the user decides; answer drafts live in the Session store above.
  const [minimized, setMinimized] = useState(false);
  const [promptExpanded, setPromptExpanded] = useState(false);
  const [promptOverflow, setPromptOverflow] = useState(false);
  // The free-form textarea autofocuses on first presentation; re-expanding a
  // collapsed question must not steal focus from the expand toggle back into
  // the input, so focus is granted once per question index.
  const focusedQuestions = useRef(new Set<number>());
  const questionScroll = useRef<HTMLDivElement>(null);
  const promptContent = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (questionScroll.current !== null) questionScroll.current.scrollTop = 0;
    setPromptExpanded(false);
  }, [index]);
  // Every navigation write stays in bounds and drafts mirrors questions 1:1.
  // oxlint-disable-next-line typescript/no-non-null-assertion
  const question = questions[index]!;
  // oxlint-disable-next-line typescript/no-non-null-assertion
  const draft = drafts[index]!;
  const hasOptions = (question.options?.length ?? 0) > 0;

  useLayoutEffect(() => {
    if (minimized) {
      setPromptOverflow(false);
      return;
    }
    const el = promptContent.current;
    if (el === null) return;
    const measure = (): void => {
      if (!promptExpanded) {
        setPromptOverflow(el.scrollHeight > el.clientHeight + 2);
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  }, [minimized, promptExpanded, index, question.question, question.detail]);

  useEffect(() => {
    if (minimized) pending.releaseFocus();
  }, [minimized, pending]);

  const replaceProgress = (nextIndex: number, nextDrafts: QuestionDraftAnswer[]): void => {
    actions.replace(pending.key, {
      index: nextIndex,
      drafts: nextDrafts,
      ...(waitDisposition.current === undefined ? {} : { wait: waitDisposition.current }),
    });
  };

  const takeTime = (): void => {
    waitDisposition.current = "waiting";
    pending.takeTime();
    replaceProgress(index, drafts);
  };

  const engage = (): void => {
    if (waitDisposition.current !== undefined) return;
    waitDisposition.current = "editing";
    pending.engage();
  };

  const focusAnswerSurface = (event: FocusEvent<HTMLDivElement>): void => {
    if (!event.currentTarget.contains(event.relatedTarget)) pending.holdFocus();
  };

  const blurAnswerSurface = (event: FocusEvent<HTMLDivElement>): void => {
    if (!event.currentTarget.contains(event.relatedTarget)) pending.releaseFocus();
  };

  useEffect(() => {
    const release = (): void => {
      pending.releaseFocus();
    };
    const refocus = (): void => {
      if (waitDisposition.current === "editing") {
        pending.engage();
        return;
      }
      if (questionScroll.current?.contains(document.activeElement) === true) pending.holdFocus();
    };
    const visibilityChanged = (): void => {
      if (document.hidden) release();
      else refocus();
    };
    window.addEventListener("blur", release);
    window.addEventListener("focus", refocus);
    document.addEventListener("visibilitychange", visibilityChanged);
    return () => {
      release();
      window.removeEventListener("blur", release);
      window.removeEventListener("focus", refocus);
      document.removeEventListener("visibilitychange", visibilityChanged);
    };
  }, [pending]);

  const dismissFlow = (): void => {
    if (busyLocked) return;
    // A tool-call-keyed panel only leaves the seat; nothing is sent and nothing
    // is persisted, and the tool call row brings it back.
    if (pending.dismissal === "hide") {
      void pending.dismiss();
      return;
    }
    if (!canSubmit) {
      setError({ key: "error.unavailable" });
      return;
    }
    setBusy("cancel");
    setError(null);
    sentVia.current = "waterfall";
    void pending.dismiss().catch((cause: unknown) => {
      sentVia.current = null;
      setBusy(null);
      setError({ text: cause instanceof Error ? cause.message : String(cause) });
    });
  };

  const updateDraft = (
    update: (current: QuestionDraftAnswer) => QuestionDraftAnswer,
    nextIndex = index,
  ): void => {
    engage();
    const nextDrafts = drafts.map((item, itemIndex) => (itemIndex === index ? update(item) : item));
    replaceProgress(nextIndex, nextDrafts);
    setError(null);
  };

  const choose = (label: string): void => {
    updateDraft(
      (current) => {
        if (question.multiSelect === true) {
          const selected = current.selected.includes(label)
            ? current.selected.filter((item) => item !== label)
            : [...current.selected, label];
          return { ...current, selected, skipped: false };
        }
        return { selected: [label], custom: "", skipped: false };
      },
      question.multiSelect !== true && index < questions.length - 1 ? index + 1 : index,
    );
  };

  const answered = (item: QuestionDraftAnswer): boolean =>
    item.selected.length > 0 || item.custom.trim() !== "";

  const completed = (item: QuestionDraftAnswer): boolean => answered(item) || item.skipped;

  const submitDrafts = (values: QuestionDraftAnswer[]): void => {
    if (submitting) return;
    const missing = values.findIndex((item) => !completed(item));
    if (missing >= 0) {
      replaceProgress(missing, values);
      setError({ key: "error.incomplete" });
      return;
    }
    if (!canSubmit) {
      setError({ key: "error.unavailable" });
      return;
    }
    const answer: QuestionAnswer = {
      answers: questions.map((item, itemIndex) => {
        const value = values[itemIndex] as QuestionDraftAnswer;
        if (value.skipped) return { id: item.id, selected: [] };
        const custom = value.custom.trim();
        return {
          id: item.id,
          selected: custom === "" || item.multiSelect === true ? value.selected : [],
          ...(custom === "" ? {} : { custom }),
        };
      }),
    };
    setBusy("answer");
    setError(null);
    // The external-store render can lag the carrier as a timed call continues.
    // Read the channel used by answer() in this same event turn.
    const channel = pending.snapshot().channel;
    sentVia.current = channel === "waterfall" ? "waterfall" : null;
    void pending
      .answer(answer)
      .then(() => {
        if (channel !== "rpc") return;
        sentVia.current = null;
        setBusy(null);
        setError(null);
        void pending.dismiss().catch(() => {
          setError({ key: "status.sent" });
        });
      })
      .catch((cause: unknown) => {
        sentVia.current = null;
        setBusy(null);
        setError({ text: cause instanceof Error ? cause.message : String(cause) });
      });
  };

  const continueFlow = (): void => {
    if (submitting) return;
    if (!answered(draft)) {
      setError({ key: "error.unanswered" });
      return;
    }
    if (index < questions.length - 1) {
      replaceProgress(index + 1, drafts);
      setError(null);
      return;
    }
    submitDrafts(drafts);
  };

  // Shared by the inline custom field and the optionless one: a multi-select
  // draft retains checked labels, while a single-select custom answer replaces
  // its selection. Plain Enter breaks a line on touch devices.
  const draftCustom = (event: ChangeEvent<HTMLTextAreaElement>): void => {
    const value = event.target.value;
    updateDraft((current) => ({
      ...current,
      selected: question.multiSelect === true ? current.selected : [],
      custom: value,
      skipped: false,
    }));
  };

  const continueFromCustom = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== "Enter" || event.shiftKey || isComposing(event)) return;
    if (hasCoarsePrimaryPointer() && !event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    continueFlow();
  };

  const skipQuestion = (): void => {
    if (submitting) return;
    engage();
    const nextDrafts = drafts.map((item, itemIndex) =>
      itemIndex === index ? { selected: [], custom: "", skipped: true } : item,
    );
    replaceProgress(index < questions.length - 1 ? index + 1 : index, nextDrafts);
    setError(null);
    if (index < questions.length - 1) {
      return;
    }
    submitDrafts(nextDrafts);
  };

  const showCountdown =
    countdown !== undefined &&
    card.waitState !== "waiting" &&
    card.waitState !== "editing" &&
    card.waitState !== "continued";
  const showHeld =
    countdown !== undefined && (card.waitState === "waiting" || card.waitState === "editing");
  const hasStatusStrip =
    showCountdown || card.state === "continued" || showHeld || review !== undefined;
  const headingId = `question-${pending.key}-${String(index)}`;

  return (
    <div className={css.frame} data-question-key={pending.key}>
      <section
        className={clsx(css.card, minimized && css.cardMinimized)}
        aria-labelledby={headingId}
      >
        <header className={css.topBar}>
          <div className={css.topBarLeading}>
            {question.header !== undefined && <div className={css.eyebrow}>{question.header}</div>}
            {minimized && (
              <h2 className={css.minimizedTitle} id={headingId}>
                {question.question}
              </h2>
            )}
          </div>
          {hasStatusStrip && (
            <div className={css.statusGroup}>
              {showCountdown && (
                <span className={css.waitStatus}>
                  {t(countdown.running ? "wait.countdown" : "wait.paused", {
                    seconds: Math.ceil(countdown.remainingMs / 1000),
                  })}
                </span>
              )}
              {showCountdown && (
                <Button variant="outline" size="sm" className={css.waitButton} onClick={takeTime}>
                  {t("wait.takeTime")}
                </Button>
              )}
              {card.state === "continued" && (
                <span className={css.waitStatus}>{t("wait.continued")}</span>
              )}
              {/* A held or frozen countdown says so; a request that never carried
                one waits silently, as the blocking question always has. */}
              {showHeld && <span className={css.waitStatus}>{t("wait.held")}</span>}
              {review !== undefined && <span className={css.waitStatus}>{t("review.status")}</span>}
            </div>
          )}
          <div className={css.iconActions}>
            <button
              type="button"
              className={css.iconButton}
              aria-label={t(minimized ? "nav.maximize" : "nav.minimize")}
              title={t(minimized ? "nav.maximize" : "nav.minimize")}
              aria-expanded={!minimized}
              disabled={busyLocked}
              onClick={() => {
                setMinimized((current) => !current);
              }}
            >
              {minimized ? <IconChevronUpOutlineRegular /> : <IconChevronDownOutlineRegular />}
            </button>
            <button
              type="button"
              className={css.iconButton}
              aria-label={t(pending.dismissal === "hide" ? "nav.close" : "nav.cancel")}
              title={t(pending.dismissal === "hide" ? "nav.close" : "nav.cancel")}
              disabled={busyLocked}
              onClick={dismissFlow}
            >
              <IconCloseOutlineRegular />
            </button>
          </div>
        </header>

        {!minimized && (
          <div
            ref={questionScroll}
            className={css.scrollArea}
            data-question-scroll
            tabIndex={0}
            onFocusCapture={focusAnswerSurface}
            onBlurCapture={blurAnswerSurface}
          >
            <div key={index} className={css.body} data-step-dir={stepDir}>
              <div className={css.promptBlock}>
                <div
                  ref={promptContent}
                  className={clsx(
                    css.promptContent,
                    !promptExpanded && css.promptCollapsed,
                    !promptExpanded && promptOverflow && css.promptFaded,
                  )}
                >
                  <h2 className={css.title} id={headingId}>
                    {question.question}
                  </h2>
                  {question.detail !== undefined && (
                    <div className={css.detail}>
                      <MarkdownText text={question.detail} labels={markdownLabels} />
                    </div>
                  )}
                </div>
                {(promptOverflow || promptExpanded) && (
                  <button
                    type="button"
                    className={css.promptToggle}
                    aria-expanded={promptExpanded}
                    onClick={() => {
                      setPromptExpanded((current) => !current);
                    }}
                  >
                    <span>{t(promptExpanded ? "prompt.collapse" : "prompt.expand")}</span>
                    {promptExpanded ? (
                      <IconChevronUpOutlineRegular size={14} />
                    ) : (
                      <IconChevronDownOutlineRegular size={14} />
                    )}
                  </button>
                )}
              </div>
              <div
                className={css.options}
                role={question.multiSelect === true ? "group" : "radiogroup"}
              >
                {(question.options ?? []).map((option, optionIndex) => {
                  const selected = draft.selected.includes(option.label);
                  const display = parseRecommendedLabel(option.label);
                  return (
                    <button
                      type="button"
                      key={`${option.label}-${String(optionIndex)}`}
                      className={clsx(css.option, selected && css.optionSelected)}
                      role={question.multiSelect === true ? "checkbox" : "radio"}
                      aria-checked={selected}
                      aria-label={display.label}
                      disabled={answerLocked}
                      onClick={() => {
                        choose(option.label);
                      }}
                      onKeyDown={(event) => {
                        if (event.key !== "Enter") return;
                        event.preventDefault();
                        submitDrafts(drafts);
                      }}
                    >
                      {question.multiSelect === true ? (
                        <span
                          className={clsx(css.checkbox, selected && css.checkboxChecked)}
                          aria-hidden="true"
                        >
                          {selected && <IconCheckOutlineRegular size={12} />}
                        </span>
                      ) : (
                        <span className={css.number}>{optionIndex + 1}</span>
                      )}
                      <span className={css.optionCopy}>
                        <span className={css.optionLine}>
                          <span className={css.optionLabel}>{display.label}</span>
                          {display.recommended && (
                            <span className={css.badge}>{t("option.recommended")}</span>
                          )}
                          {option.description !== undefined && (
                            <span className={css.description}>{option.description}</span>
                          )}
                        </span>
                      </span>
                    </button>
                  );
                })}

                {review !== undefined && draft.skipped && (
                  <p className={css.reviewNote}>{t("review.skipped")}</p>
                )}

                {/* A review card keeps the free-text field only when the
                    recorded answer used it; an empty disabled box with a
                    placeholder would read as somewhere to type. */}
                {(!hasOptions || question.allowOther !== false) &&
                  (review === undefined || draft.custom !== "") &&
                  (hasOptions ? (
                    <div
                      className={clsx(css.customRow, draft.custom !== "" && css.customRowActive)}
                    >
                      {question.multiSelect === true ? (
                        <span
                          className={clsx(css.checkbox, draft.custom !== "" && css.checkboxChecked)}
                          aria-hidden="true"
                        >
                          {draft.custom !== "" && <IconCheckOutlineRegular size={12} />}
                        </span>
                      ) : (
                        <span className={css.number} aria-hidden="true">
                          <IconEditOutlineRegular size={12} />
                        </span>
                      )}
                      <AnswerField
                        variant="inline"
                        value={draft.custom}
                        disabled={answerLocked}
                        placeholder={t("custom.placeholder")}
                        onChange={draftCustom}
                        onKeyDown={continueFromCustom}
                      />
                    </div>
                  ) : (
                    <AnswerField
                      // A missing countdown does not imply an indefinite request:
                      // a timed request can still be awaiting its claim's first frame.
                      autoFocus={
                        canSubmit &&
                        countdown === undefined &&
                        !answerLocked &&
                        !focusedQuestions.current.has(index)
                      }
                      variant="block"
                      value={draft.custom}
                      disabled={answerLocked}
                      placeholder={t("custom.placeholder")}
                      onFocus={() => {
                        focusedQuestions.current.add(index);
                      }}
                      onChange={draftCustom}
                      onKeyDown={continueFromCustom}
                    />
                  ))}
              </div>
            </div>
          </div>
        )}

        {!minimized && (
          <footer className={css.footer}>
            {questions.length > 1 && (
              <div className={css.pager}>
                <button
                  type="button"
                  className={css.iconButton}
                  aria-label={t("nav.prev")}
                  disabled={index === 0 || busyLocked}
                  onClick={() => {
                    replaceProgress(index - 1, drafts);
                    setError(null);
                  }}
                >
                  <IconChevronLeftOutlineRegular />
                </button>
                <span className={css.progress}>
                  {index + 1} / {questions.length}
                </span>
                <button
                  type="button"
                  className={css.iconButton}
                  aria-label={t("nav.next")}
                  disabled={index === questions.length - 1 || busyLocked}
                  onClick={() => {
                    replaceProgress(index + 1, drafts);
                    setError(null);
                  }}
                >
                  <IconChevronRightOutlineRegular />
                </button>
              </div>
            )}
            <div className={css.feedback} role="status">
              {error === null ? null : "key" in error ? t(error.key) : error.text}
            </div>
            {/* A review card has nothing to send: the pager alone walks the record. */}
            {review === undefined && (
              <div className={css.footerActions}>
                <Button variant="ghost" disabled={answerLocked} onClick={skipQuestion}>
                  {t("action.skip")}
                </Button>
                <Button
                  variant="primary"
                  disabled={
                    answerLocked ||
                    !answered(draft) ||
                    (index === questions.length - 1 && !canSubmit)
                  }
                  onClick={continueFlow}
                >
                  {submitting
                    ? t("submitting")
                    : index === questions.length - 1
                      ? t("submit")
                      : t("action.next")}
                </Button>
              </div>
            )}
          </footer>
        )}
      </section>
    </div>
  );
}
