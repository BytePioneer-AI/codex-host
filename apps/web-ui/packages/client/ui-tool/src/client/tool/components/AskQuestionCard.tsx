/** Ask-user inline result card rendered directly in the message stream. @module */

import clsx from "clsx";
import {
  IconCheckCircleOutlineRegular,
  IconCloseCircleFillRegular,
  IconInfoOutlineRegular,
  IconInspectOutlineRegular,
  IconWarningOutlineRegular,
  StateDot,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type {
  AskQuestionCardModel,
  AskQuestionCardTone,
} from "../models/ask-question-card-model.ts";
import css from "./AskQuestionCard.module.css";

export interface AskQuestionCardProps {
  readonly card: AskQuestionCardModel;
  readonly inspect?: (() => void) | undefined;
  readonly inspectLabel?: string | undefined;
}

function toneOf(card: AskQuestionCardModel): AskQuestionCardTone {
  return card.kind === "answered" ? "answered" : card.tone;
}

function StatusIcon({ tone }: { readonly tone: AskQuestionCardTone }) {
  switch (tone) {
    case "answered":
      return <IconCheckCircleOutlineRegular size={16} />;
    case "cancelled":
      return <IconCloseCircleFillRegular size={16} />;
    case "interrupted":
      return <IconWarningOutlineRegular size={16} />;
    case "closed":
      return <IconInfoOutlineRegular size={16} />;
    case "pending":
      return <StateDot state="ongoing" size={10} />;
  }
}

/**
 * Render an expanded ask-user result or status card inline in the conversation flow.
 * @param props - Localized card data and optional trajectory inspect callback.
 * @returns The directly expanded question-and-answer card.
 */
export function AskQuestionCard({ card, inspect, inspectLabel }: AskQuestionCardProps) {
  const tone = toneOf(card);
  return (
    <section className={css.card} data-ask-question-card={tone} aria-label={card.title}>
      <header className={css.header}>
        <span className={clsx(css.statusIcon, css[`tone_${tone}`])} aria-hidden="true">
          <StatusIcon tone={tone} />
        </span>
        <span className={css.title}>{card.title}</span>
        {inspect !== undefined && inspectLabel !== undefined && (
          <button
            type="button"
            className={css.inspectButton}
            onClick={inspect}
            aria-label={inspectLabel}
            title={inspectLabel}
          >
            <IconInspectOutlineRegular size={13} />
            <span>{inspectLabel}</span>
          </button>
        )}
      </header>
      {card.kind === "unanswered" ? (
        <div className={css.body}>
          {card.verdict !== "" && <p className={css.verdict}>{card.verdict}</p>}
          {card.questions.length > 0 && (
            <ul className={css.questionList}>
              {card.questions.map((question) => (
                <li className={css.unansweredQuestion} key={question.id}>
                  {question.question}
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : (
        <dl className={css.list}>
          {card.questions.map((question) => (
            <div className={css.item} key={question.id}>
              <dt className={css.question}>{question.question}</dt>
              <dd className={css.answer}>
                {question.answers.length === 0 ? (
                  <span className={css.skipped}>{card.skippedLabel}</span>
                ) : (
                  question.answers.map((answer, index) => (
                    <span className={css.answerLine} key={`${question.id}-${String(index)}`}>
                      {answer}
                    </span>
                  ))
                )}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}
