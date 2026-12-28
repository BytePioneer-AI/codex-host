import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FocusEvent,
  type KeyboardEvent,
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
  IconInspectOutlineRegular,
  IconQuestionOutlineRegular,
  MarkdownText,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { InlineQuestionSlotProps, PendingQuestion } from "./contract/slots.ts";
import type { QuestionDraftAnswer } from "./draft-store.ts";
import {
  buildInitialDrafts,
  buildQuestionAnswer,
  isComposing,
  isDraftAnswered,
  isDraftCompleted,
  isQuestionDraftProgress,
  parseRecommendedLabel,
  REMOVED_CARD,
  type QuestionFeedback,
} from "./question-helpers.ts";
import css from "./InlineQuestionCard.module.css";

interface InlineAnswerFieldProps {
  readonly variant: "inline" | "block";
  readonly value: string;
  readonly placeholder: string;
  readonly disabled: boolean;
  readonly onChange: (event: ChangeEvent<HTMLTextAreaElement>) => void;
  readonly onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  readonly onCompositionStart: () => void;
  readonly onCompositionEnd: () => void;
}

function InlineAnswerField(props: InlineAnswerFieldProps) {
  return (
    <div
      className={clsx(css.field, props.variant === "inline" ? css.customInline : css.customBlock)}
    >
      <div aria-hidden className={css.fieldMirror}>{`${props.value}\n`}</div>
      <textarea
        className={css.fieldInput}
        value={props.value}
        disabled={props.disabled}
        rows={1}
        placeholder={props.placeholder}
        onChange={props.onChange}
        onKeyDown={props.onKeyDown}
        onCompositionStart={props.onCompositionStart}
        onCompositionEnd={props.onCompositionEnd}
      />
    </div>
  );
}

/**
 * Slot entry for `tool.call.ask-question`: renders the interactive inline
 * question card while a matching `PendingQuestion` is active, and falls back
 * to the row's static view otherwise.
 */
export function InlineQuestionSlot(props: InlineQuestionSlotProps) {
  const pending = props.useInlineQuestion(props.callId, (item) => item);
  if (pending === undefined) return props.fallback;
  return (
    <InlineQuestionCard
      key={pending.key}
      pending={pending}
      inspect={props.inspect}
      t={props.t}
      useStore={props.useStore}
      useQuestionCard={props.useQuestionCard}
      actions={props.actions}
    />
  );
}

type InlineQuestionCardProps = {
  readonly pending: PendingQuestion;
  readonly inspect?: (() => void) | undefined;
} & Pick<InlineQuestionSlotProps, "t" | "useStore" | "useQuestionCard" | "actions">;

/**
 * Interactive question card anchored directly inside the conversation message
 * stream. Preserves full draft persistence, foreground wait / continued RPC
 * lifecycles, CJK IME protection, and mobile touch ergonomics without covering
 * the bottom composer.
 */
export function InlineQuestionCard({
  pending,
  inspect,
  t,
  useStore,
  useQuestionCard,
  actions,
}: InlineQuestionCardProps) {
  const questions = pending.questions;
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
  const initialDrafts = useMemo(() => buildInitialDrafts(questions), [questions]);
  const stored = useStore((state) => state.progressByRequest[pending.key]);
  const storedProgress = isQuestionDraftProgress(stored, questions.length) ? stored : undefined;
  const index = storedProgress?.index ?? 0;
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
  const [error, setError] = useState<QuestionFeedback | null>(null);
  const card = useQuestionCard(pending.key, (snapshot) => snapshot ?? REMOVED_CARD);
  const canSubmit = card.channel !== "none";
  const submitting = card.submitting || busy === "answer";
  const locked = submitting || busy === "cancel";
  const sentVia = useRef<"waterfall" | null>(null);
  const composingRef = useRef(false);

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

  const countdown = card.countdown;
  const [promptExpanded, setPromptExpanded] = useState(false);
  const [promptOverflow, setPromptOverflow] = useState(false);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const promptContent = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    setPromptExpanded(false);
  }, [index]);

  // Every navigation write stays in bounds and drafts mirrors questions 1:1.
  // oxlint-disable-next-line typescript/no-non-null-assertion
  const question = questions[index]!;
  // oxlint-disable-next-line typescript/no-non-null-assertion
  const draft = drafts[index]!;
  const hasOptions = (question.options?.length ?? 0) > 0;

  useLayoutEffect(() => {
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
  }, [promptExpanded, index, question.question, question.detail]);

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

  const focusSurface = (event: FocusEvent<HTMLDivElement>): void => {
    if (!event.currentTarget.contains(event.relatedTarget)) pending.holdFocus();
  };

  const blurSurface = (event: FocusEvent<HTMLDivElement>): void => {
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
      if (surfaceRef.current?.contains(document.activeElement) === true) pending.holdFocus();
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

  const cancelFlow = (): void => {
    if (locked) return;
    if (card.channel !== "waterfall") {
      setError({ key: "error.unavailable" });
      return;
    }
    setBusy("cancel");
    setError(null);
    sentVia.current = "waterfall";
    void pending.cancel().catch((cause: unknown) => {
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

  const submitDrafts = (values: QuestionDraftAnswer[]): void => {
    if (submitting) return;
    const missing = values.findIndex((item) => !isDraftCompleted(item));
    if (missing >= 0) {
      replaceProgress(missing, values);
      setError({ key: "error.incomplete" });
      return;
    }
    if (!canSubmit) {
      setError({ key: "error.unavailable" });
      return;
    }
    const answer = buildQuestionAnswer(questions, values);
    setBusy("answer");
    setError(null);
    const channel = pending.snapshot().channel;
    sentVia.current = channel === "waterfall" ? "waterfall" : null;
    void pending
      .answer(answer)
      .then(() => {
        if (channel !== "rpc") return;
        sentVia.current = null;
        setBusy(null);
        setError(null);
      })
      .catch((cause: unknown) => {
        sentVia.current = null;
        setBusy(null);
        setError({ text: cause instanceof Error ? cause.message : String(cause) });
      });
  };

  const continueFlow = (): void => {
    if (submitting) return;
    if (!isDraftAnswered(draft)) {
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
    if (event.key !== "Enter" || event.shiftKey || composingRef.current || isComposing(event)) {
      return;
    }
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
    if (index < questions.length - 1) return;
    submitDrafts(nextDrafts);
  };

  const showCountdown =
    countdown !== undefined &&
    card.waitState !== "waiting" &&
    card.waitState !== "editing" &&
    card.waitState !== "continued";
  const showHeld =
    countdown !== undefined && (card.waitState === "waiting" || card.waitState === "editing");
  const hasStatusStrip = showCountdown || card.state === "continued" || showHeld;
  const headingId = `inline-question-${pending.key}-${String(index)}`;
  const headerTitle = question.header ?? t("inline.title");

  return (
    <section
      ref={surfaceRef}
      className={css.card}
      data-inline-question-key={pending.key}
      aria-labelledby={headingId}
      aria-busy={locked}
      onFocusCapture={focusSurface}
      onBlurCapture={blurSurface}
    >
      <header className={css.header}>
        <div className={css.headerLeading}>
          <span className={css.headerIcon} aria-hidden="true">
            <IconQuestionOutlineRegular size={16} />
          </span>
          <span className={css.headerTitle}>{headerTitle}</span>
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
            {showHeld && <span className={css.waitStatus}>{t("wait.held")}</span>}
          </div>
        )}
        <div className={css.headerActions}>
          {inspect !== undefined && (
            <button
              type="button"
              className={css.iconButton}
              aria-label={t("inline.inspect")}
              title={t("inline.inspect")}
              onClick={inspect}
            >
              <IconInspectOutlineRegular size={14} />
            </button>
          )}
          {card.channel === "waterfall" && (
            <button
              type="button"
              className={css.iconButton}
              aria-label={t("nav.cancel")}
              title={t("nav.cancel")}
              disabled={locked}
              onClick={cancelFlow}
            >
              <IconCloseOutlineRegular size={14} />
            </button>
          )}
        </div>
      </header>

      {questions.length > 1 && (
        <div className={css.steps} role="tablist" aria-label={t("inline.title")}>
          {questions.map((item, itemIndex) => {
            // drafts mirrors questions 1:1.
            // oxlint-disable-next-line typescript/no-non-null-assertion
            const itemDraft = drafts[itemIndex]!;
            const active = itemIndex === index;
            const answered = isDraftAnswered(itemDraft);
            const stepLabel = item.header ?? t("inline.questionStep", { index: itemIndex + 1 });
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={clsx(
                  css.stepPill,
                  active && css.stepPillActive,
                  answered && css.stepPillAnswered,
                  itemDraft.skipped && css.stepPillSkipped,
                )}
                disabled={locked}
                onClick={() => {
                  replaceProgress(itemIndex, drafts);
                  setError(null);
                }}
              >
                <span className={css.stepIndex} aria-hidden="true">
                  {answered ? <IconCheckOutlineRegular size={11} /> : itemIndex + 1}
                </span>
                <span className={css.stepLabel}>{stepLabel}</span>
              </button>
            );
          })}
        </div>
      )}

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
            <h3 className={css.title} id={headingId}>
              {question.question}
            </h3>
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
          aria-labelledby={headingId}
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
                disabled={locked}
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
                  <span className={css.number} aria-hidden="true">
                    {optionIndex + 1}
                  </span>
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

          {(!hasOptions || question.allowOther !== false) &&
            (hasOptions ? (
              <div className={clsx(css.customRow, draft.custom !== "" && css.customRowActive)}>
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
                <InlineAnswerField
                  variant="inline"
                  value={draft.custom}
                  disabled={locked}
                  placeholder={t("custom.placeholder")}
                  onChange={draftCustom}
                  onKeyDown={continueFromCustom}
                  onCompositionStart={() => {
                    composingRef.current = true;
                  }}
                  onCompositionEnd={() => {
                    queueMicrotask(() => {
                      composingRef.current = false;
                    });
                  }}
                />
              </div>
            ) : (
              <InlineAnswerField
                variant="block"
                value={draft.custom}
                disabled={locked}
                placeholder={t("custom.placeholder")}
                onChange={draftCustom}
                onKeyDown={continueFromCustom}
                onCompositionStart={() => {
                  composingRef.current = true;
                }}
                onCompositionEnd={() => {
                  queueMicrotask(() => {
                    composingRef.current = false;
                  });
                }}
              />
            ))}
        </div>
      </div>

      <footer className={css.footer}>
        <div className={css.feedback} role="status">
          {error === null ? null : "key" in error ? t(error.key) : error.text}
        </div>
        {questions.length > 1 && (
          <div className={css.pager}>
            <button
              type="button"
              className={css.iconButton}
              aria-label={t("nav.prev")}
              disabled={index === 0 || locked}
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
              disabled={index === questions.length - 1 || locked}
              onClick={() => {
                replaceProgress(index + 1, drafts);
                setError(null);
              }}
            >
              <IconChevronRightOutlineRegular />
            </button>
          </div>
        )}
        <div className={css.footerActions}>
          <Button variant="ghost" disabled={locked} onClick={skipQuestion}>
            {t("action.skip")}
          </Button>
          <Button
            variant="primary"
            disabled={
              locked || !isDraftAnswered(draft) || (index === questions.length - 1 && !canSubmit)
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
      </footer>
    </section>
  );
}
