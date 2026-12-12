/**
 * Pure draft-state and answer-payload helpers for `GroupInteractionTray`.
 * Uses `ReadonlyMap` rather than plain objects so protocol-allowed question IDs
 * such as `"constructor"` or `"toString"` never collide with `Object.prototype`.
 */

export interface InteractionQuestionOptionLike {
  readonly label: string;
  readonly description?: string | undefined;
}

export interface InteractionQuestionItemLike {
  readonly id: string;
  readonly header?: string | undefined;
  readonly question: string;
  readonly detail?: string | undefined;
  readonly multiSelect?: boolean | undefined;
  readonly allowOther?: boolean | undefined;
  readonly options?: readonly InteractionQuestionOptionLike[] | undefined;
}

export interface QuestionDraftEntry {
  readonly selected: readonly string[];
  readonly custom: string;
  readonly skipped?: boolean | undefined;
}

export interface BuiltQuestionAnswer {
  readonly id: string;
  readonly selected: readonly string[];
  readonly custom?: string | undefined;
}

const EMPTY_DRAFT: QuestionDraftEntry = { selected: [], custom: "" };

export function emptyQuestionDraftMap(): ReadonlyMap<string, QuestionDraftEntry> {
  return new Map();
}

export function getQuestionDraft(
  drafts: ReadonlyMap<string, QuestionDraftEntry>,
  questionId: string,
): QuestionDraftEntry {
  return drafts.get(questionId) ?? EMPTY_DRAFT;
}

/**
 * Mirrors native `QuestionComposer` and `ch-interactions.ts`:
 * free-text questions (no options) always allow text; choice questions allow
 * free-text unless `allowOther === false`.
 */
export function questionAllowsCustomText(question: InteractionQuestionItemLike): boolean {
  const hasOptions = (question.options?.length ?? 0) > 0;
  return !hasOptions || question.allowOther !== false;
}

export function toggleQuestionOptionDraft(
  prev: ReadonlyMap<string, QuestionDraftEntry>,
  question: InteractionQuestionItemLike,
  label: string,
): ReadonlyMap<string, QuestionDraftEntry> {
  const next = new Map(prev);
  const current = getQuestionDraft(prev, question.id);
  if (question.multiSelect === true) {
    const exists = current.selected.includes(label);
    const selected = exists
      ? current.selected.filter((item) => item !== label)
      : [...current.selected, label];
    next.set(question.id, { ...current, selected, skipped: false });
  } else {
    next.set(question.id, { selected: [label], custom: "", skipped: false });
  }
  return next;
}

export function setQuestionCustomDraft(
  prev: ReadonlyMap<string, QuestionDraftEntry>,
  question: InteractionQuestionItemLike,
  value: string,
): ReadonlyMap<string, QuestionDraftEntry> {
  if (!questionAllowsCustomText(question)) return prev;
  const next = new Map(prev);
  const current = getQuestionDraft(prev, question.id);
  next.set(question.id, {
    selected: question.multiSelect === true ? current.selected : [],
    custom: value,
    skipped: false,
  });
  return next;
}

export function toggleQuestionSkipDraft(
  prev: ReadonlyMap<string, QuestionDraftEntry>,
  question: InteractionQuestionItemLike,
): ReadonlyMap<string, QuestionDraftEntry> {
  const next = new Map(prev);
  const current = getQuestionDraft(prev, question.id);
  const nextSkipped = current.skipped !== true;
  next.set(
    question.id,
    nextSkipped ? { selected: [], custom: "", skipped: true } : { ...current, skipped: false },
  );
  return next;
}

export function buildQuestionAnswerPayload(
  questions: readonly InteractionQuestionItemLike[],
  drafts: ReadonlyMap<string, QuestionDraftEntry>,
): { readonly answers: readonly BuiltQuestionAnswer[]; readonly hasMissing: boolean } {
  const answers: BuiltQuestionAnswer[] = questions.map((question) => {
    const entry = getQuestionDraft(drafts, question.id);
    if (entry.skipped === true) {
      return { id: question.id, selected: [] };
    }
    const allowsCustom = questionAllowsCustomText(question);
    const custom = allowsCustom ? entry.custom.trim() : "";
    return {
      id: question.id,
      selected: custom === "" || question.multiSelect === true ? entry.selected : [],
      ...(custom === "" ? {} : { custom }),
    };
  });
  const hasMissing = questions.some((question, index) => {
    const entry = drafts.get(question.id);
    if (entry?.skipped === true) return false;
    const answer = answers[index]!;
    return answer.selected.length === 0 && (answer.custom === undefined || answer.custom === "");
  });
  return { answers, hasMissing };
}
