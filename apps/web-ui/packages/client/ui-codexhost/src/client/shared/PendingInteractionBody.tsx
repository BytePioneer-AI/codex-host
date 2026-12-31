/**
 * Shared pending-interaction card body for Group Chat and Side Chat.
 * Handles native Harness approvals, plan reviews, interactive user questions,
 * and direct PendingApproval carriers without duplicating narrowing or draft logic.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import {
  ApprovalCard,
  Button,
  observeComposition,
  triggerMobileHapticNotification,
  type ApprovalCardAction,
  type ApprovalCardActionEffect,
  type ApprovalCardFileDiff,
  type ApprovalCardLabels,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  buildQuestionAnswerPayload,
  emptyQuestionDraftMap,
  getQuestionDraft,
  questionAllowsCustomText,
  setQuestionCustomDraft,
  toggleQuestionOptionDraft,
  toggleQuestionSkipDraft,
  type InteractionQuestionItemLike,
  type QuestionDraftEntry,
} from "../groups/group-interaction-drafts.ts";
import css from "./PendingInteractionBody.module.css";

export interface PendingApprovalActionLike {
  readonly label: string;
  readonly effect: ApprovalCardActionEffect;
}

export interface PendingQuestionIntentLike {
  readonly kind?: string | undefined;
  readonly toolLabel?: string | undefined;
  readonly command?: string | undefined;
  readonly files?: readonly ApprovalCardFileDiff[] | undefined;
  readonly actions?: readonly PendingApprovalActionLike[] | undefined;
  readonly approve?: string | undefined;
}

export interface PendingQuestionItemLike extends InteractionQuestionItemLike {
  readonly intent?: PendingQuestionIntentLike | undefined;
}

export interface PendingQuestionLike {
  readonly kind: "question" | "plan-review" | "approval";
  readonly key?: string | undefined;
  readonly questions: readonly PendingQuestionItemLike[];
  readonly answer: (answer: {
    readonly answers: readonly {
      readonly id: string;
      readonly selected: readonly string[];
      readonly custom?: string | undefined;
    }[];
  }) => Promise<void>;
  readonly dismiss?: (() => Promise<void>) | undefined;
  readonly snapshot?: (() => { readonly channel?: string | undefined }) | undefined;
}

export interface PendingApprovalLike {
  readonly kind: "approval";
  readonly key?: string | undefined;
  readonly toolName: string;
  readonly reason?: string | undefined;
  readonly displayReason?: Readonly<Record<string, string>> | undefined;
  readonly answer: (outcome: "allowed-once" | "rejected") => Promise<void>;
}

export function isPendingQuestionLike(value: unknown): value is PendingQuestionLike {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<PendingQuestionLike>;
  return Array.isArray(candidate.questions) && typeof candidate.answer === "function";
}

export function isPendingApprovalLike(value: unknown): value is PendingApprovalLike {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<PendingApprovalLike>;
  return (
    candidate.kind === "approval" &&
    typeof candidate.toolName === "string" &&
    typeof candidate.answer === "function"
  );
}

export function pendingInteractionKind(
  pending: unknown,
): "approval" | "plan-review" | "question" | undefined {
  if (isPendingQuestionLike(pending)) {
    if (extractApprovalReview(pending.questions) !== undefined) return "approval";
    if (extractPlanReview(pending.questions) !== undefined) return "plan-review";
    return "question";
  }
  if (isPendingApprovalLike(pending)) return "approval";
  return undefined;
}

function ownStringValue(record: Readonly<Record<string, string>>, key: string): string | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function localizedDisplayReason(
  displayReason: Readonly<Record<string, string>> | undefined,
  fallback: string | undefined,
): string | undefined {
  if (displayReason === undefined) return fallback;
  const lang = typeof document !== "undefined" ? document.documentElement.lang || "en" : "en";
  const base = lang.split("-")[0] ?? "en";
  return (
    ownStringValue(displayReason, lang) ??
    ownStringValue(displayReason, base) ??
    ownStringValue(displayReason, "en") ??
    fallback
  );
}

export function extractApprovalReview(questions: readonly PendingQuestionItemLike[]) {
  if (questions.length !== 1) return undefined;
  const q = questions[0]!;
  const intent = q.intent;
  if (intent?.kind !== "approval" || q.multiSelect === true) return undefined;
  const rawActions = intent.actions ?? [];
  if (rawActions.length === 0) return undefined;
  const options = q.options ?? [];
  const actions: Array<{
    readonly label: string;
    readonly effect: ApprovalCardActionEffect;
    readonly description?: string | undefined;
  }> = [];
  for (const action of rawActions) {
    const matched = options.find((opt) => opt.label === action.label);
    if (matched === undefined) return undefined;
    actions.push({
      label: matched.label,
      effect: action.effect,
      ...(matched.description !== undefined ? { description: matched.description } : {}),
    });
  }
  return {
    id: q.id,
    question: q.question,
    detail: q.detail,
    toolLabel: intent.toolLabel,
    command: intent.command,
    files: intent.files,
    actions,
  };
}

export function extractPlanReview(questions: readonly PendingQuestionItemLike[]) {
  if (questions.length !== 1) return undefined;
  const q = questions[0]!;
  const intent = q.intent;
  if (intent?.kind !== "plan-review" || q.detail === undefined || q.multiSelect === true) {
    return undefined;
  }
  const options = q.options ?? [];
  if (options.length > 2) return undefined;
  const approve = options.find((opt) => opt.label === intent.approve);
  if (approve === undefined) return undefined;
  const decline = options.find((opt) => opt.label !== intent.approve);
  return {
    id: q.id,
    question: q.question,
    plan: q.detail,
    approve,
    decline,
  };
}

export interface PendingInteractionBodyLabels {
  readonly approvalLabels: ApprovalCardLabels;
  readonly allowOnce: string;
  readonly reject: string;
  readonly submitAnswer: string;
  readonly dismiss: string;
  readonly skip: string;
  readonly skipped: string;
  readonly otherPlaceholder: string;
  readonly answerIncomplete: string;
  readonly answerFailed: (message: string) => string;
  readonly approvalFallback: (tool: string) => string;
}

export interface PendingInteractionBodyProps {
  readonly pending: PendingQuestionLike | PendingApprovalLike;
  readonly cardKey: string;
  readonly labels: PendingInteractionBodyLabels;
  readonly testOwnerId?: string;
}

export function PendingInteractionBody({
  pending,
  cardKey,
  labels,
  testOwnerId,
}: PendingInteractionBodyProps): ReactNode {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draftsById, setDraftsById] =
    useState<ReadonlyMap<string, QuestionDraftEntry>>(emptyQuestionDraftMap);
  const compositionRef = useRef<ReturnType<typeof observeComposition> | null>(null);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const observer = observeComposition(document);
    compositionRef.current = observer;
    return () => {
      observer.dispose();
      compositionRef.current = null;
    };
  }, [cardKey]);

  // 1. Native Harness Approval routed through PendingQuestion (Codex / Claude / OpenCode / Antigravity)
  if (isPendingQuestionLike(pending)) {
    const approvalReview = extractApprovalReview(pending.questions);
    if (approvalReview !== undefined) {
      const actions: ApprovalCardAction[] = approvalReview.actions.map((action, index) => ({
        id: `${String(index)}:${action.label}`,
        label: action.label,
        effect: action.effect,
        ...(action.description !== undefined ? { tooltip: action.description } : {}),
      }));
      const decide = (action: ApprovalCardAction): void => {
        if (busy) return;
        setBusy(true);
        setError(null);
        const channel = pending.snapshot?.().channel;
        void pending
          .answer({ answers: [{ id: approvalReview.id, selected: [action.label] }] })
          .then(() => {
            if (channel === "rpc" && pending.dismiss) {
              setBusy(false);
              void pending.dismiss().catch(() => undefined);
            }
          })
          .catch((cause: unknown) => {
            triggerMobileHapticNotification("error");
            setBusy(false);
            const msg = cause instanceof Error ? cause.message : String(cause);
            setError(labels.answerFailed(msg));
          });
      };
      return (
        <div className={css.approvalWrap}>
          <ApprovalCard
            cardKey={cardKey}
            headline={approvalReview.question}
            meta={approvalReview.toolLabel}
            command={approvalReview.command}
            files={approvalReview.files}
            detail={approvalReview.detail}
            actions={actions}
            busy={busy}
            error={error}
            onAction={decide}
            labels={labels.approvalLabels}
          />
        </div>
      );
    }

    // 2. Plan review routed through PendingQuestion
    const planReview = extractPlanReview(pending.questions);
    if (planReview !== undefined) {
      const answerPlan = (label: string): void => {
        if (busy) return;
        setBusy(true);
        setError(null);
        const channel = pending.snapshot?.().channel;
        void pending
          .answer({ answers: [{ id: planReview.id, selected: [label] }] })
          .then(() => {
            if (channel === "rpc" && pending.dismiss) {
              setBusy(false);
              void pending.dismiss().catch(() => undefined);
            }
          })
          .catch((cause: unknown) => {
            triggerMobileHapticNotification("error");
            setBusy(false);
            const msg = cause instanceof Error ? cause.message : String(cause);
            setError(labels.answerFailed(msg));
          });
      };
      return (
        <div className={css.questionBody}>
          <div className={css.questionPrompt}>{planReview.question}</div>
          <pre className={css.planPreview}>{planReview.plan}</pre>
          {error !== null && (
            <div className={css.errorText} role="alert">
              {error}
            </div>
          )}
          <div className={css.questionFooter}>
            {planReview.decline !== undefined && (
              <Button
                variant="outline"
                size="sm"
                className={css.trayActionBtn}
                disabled={busy}
                onClick={() => answerPlan(planReview.decline!.label)}
              >
                {planReview.decline.label}
              </Button>
            )}
            <Button
              variant="primary"
              size="sm"
              className={css.trayActionBtn}
              disabled={busy}
              onClick={() => answerPlan(planReview.approve.label)}
            >
              {planReview.approve.label}
            </Button>
          </div>
        </div>
      );
    }

    // 3. Generic interactive User Question(s)
    const toggleOption = (q: PendingQuestionItemLike, label: string): void => {
      setError(null);
      setDraftsById((prev) => toggleQuestionOptionDraft(prev, q, label));
    };

    const setCustomText = (q: PendingQuestionItemLike, value: string): void => {
      setError(null);
      setDraftsById((prev) => setQuestionCustomDraft(prev, q, value));
    };

    const toggleSkipQuestion = (q: PendingQuestionItemLike): void => {
      setError(null);
      setDraftsById((prev) => toggleQuestionSkipDraft(prev, q));
    };

    const submitQuestion = (): void => {
      if (busy) return;
      const { answers, hasMissing } = buildQuestionAnswerPayload(pending.questions, draftsById);
      if (hasMissing) {
        setError(labels.answerIncomplete);
        return;
      }
      setBusy(true);
      setError(null);
      const channel = pending.snapshot?.().channel;
      void pending
        .answer({ answers })
        .then(() => {
          if (channel === "rpc" && pending.dismiss) {
            setBusy(false);
            void pending.dismiss().catch(() => undefined);
          }
        })
        .catch((cause: unknown) => {
          setBusy(false);
          const msg = cause instanceof Error ? cause.message : String(cause);
          setError(labels.answerFailed(msg));
        });
    };

    return (
      <div className={css.questionBody}>
        {pending.questions.map((q) => {
          const entry = getQuestionDraft(draftsById, q.id);
          const options = q.options ?? [];
          const allowsCustom = questionAllowsCustomText(q);
          return (
            <div key={q.id} className={css.questionItem}>
              {q.header && <div className={css.questionHeader}>{q.header}</div>}
              <div className={css.questionPrompt}>{q.question}</div>
              {pending.questions.length > 1 && (
                <Button
                  variant={entry.skipped === true ? "outline" : "ghost"}
                  size="sm"
                  className={css.trayActionBtn}
                  disabled={busy}
                  aria-pressed={entry.skipped === true}
                  data-group-question-skip={q.id}
                  onClick={() => toggleSkipQuestion(q)}
                >
                  {entry.skipped === true ? labels.skipped : labels.skip}
                </Button>
              )}
              {q.detail && <div className={css.questionDetail}>{q.detail}</div>}
              {options.length > 0 && (
                <div className={css.optionList}>
                  {options.map((opt) => {
                    const active = entry.selected.includes(opt.label);
                    return (
                      <Button
                        key={opt.label}
                        variant="outline"
                        className={clsx(css.optionBtn, active && css.optionBtnSelected)}
                        aria-pressed={active}
                        disabled={busy}
                        onClick={() => toggleOption(q, opt.label)}
                      >
                        <span className={css.optionLabel}>{opt.label}</span>
                        {opt.description && (
                          <span className={css.optionDesc}>{opt.description}</span>
                        )}
                      </Button>
                    );
                  })}
                </div>
              )}
              {allowsCustom && (
                <input
                  type="text"
                  className={css.customInput}
                  value={entry.custom}
                  disabled={busy}
                  placeholder={labels.otherPlaceholder}
                  aria-label={q.question}
                  onChange={(e) => setCustomText(q, e.target.value)}
                  onKeyDown={(e) => {
                    const guarded = compositionRef.current?.guards(e.nativeEvent) ?? false;
                    const native = e.nativeEvent;
                    if (
                      e.key === "Enter" &&
                      !guarded &&
                      !native.isComposing &&
                      e.keyCode !== 229 &&
                      native.keyCode !== 229
                    ) {
                      e.preventDefault();
                      submitQuestion();
                    }
                  }}
                />
              )}
            </div>
          );
        })}
        {error !== null && (
          <div className={css.errorText} role="alert">
            {error}
          </div>
        )}
        <div className={css.questionFooter}>
          {pending.dismiss !== undefined && (
            <Button
              variant="outline"
              size="sm"
              className={css.trayActionBtn}
              disabled={busy}
              onClick={() => {
                setBusy(true);
                void pending
                  .dismiss?.()
                  .catch((cause: unknown) => {
                    const msg = cause instanceof Error ? cause.message : String(cause);
                    setError(labels.answerFailed(msg));
                  })
                  .finally(() => setBusy(false));
              }}
            >
              {labels.dismiss}
            </Button>
          )}
          <Button
            variant="primary"
            size="sm"
            className={css.trayActionBtn}
            disabled={busy}
            {...(testOwnerId !== undefined ? { "data-group-interaction-submit": testOwnerId } : {})}
            data-pending-interaction-submit=""
            onClick={submitQuestion}
          >
            {labels.submitAnswer}
          </Button>
        </div>
      </div>
    );
  }

  // 4. Direct PendingApproval carrier (`allowed-once` / `rejected`)
  const reason = localizedDisplayReason(pending.displayReason, pending.reason);
  const actions: ApprovalCardAction[] = [
    { id: "allow-once", label: labels.allowOnce, effect: "allowOnce" },
    { id: "reject", label: labels.reject, effect: "deny" },
  ];
  const decide = (action: ApprovalCardAction): void => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const outcome = action.effect === "deny" ? "rejected" : "allowed-once";
    void pending.answer(outcome).catch((cause: unknown) => {
      triggerMobileHapticNotification("error");
      setBusy(false);
      const msg = cause instanceof Error ? cause.message : String(cause);
      setError(labels.answerFailed(msg));
    });
  };
  return (
    <div className={css.approvalWrap}>
      <ApprovalCard
        cardKey={cardKey}
        headline={reason ?? labels.approvalFallback(pending.toolName)}
        meta={pending.toolName}
        actions={actions}
        busy={busy}
        error={error}
        onAction={decide}
        labels={labels.approvalLabels}
      />
    </div>
  );
}
