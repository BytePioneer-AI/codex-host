import { createHash } from "node:crypto";
import type { HostQuestion, HostQuestionResponse } from "@codexhost/harness-adapter";
import type { HubCall } from "./desktop-hub.js";
import { isId } from "./paths.js";
import { failure } from "./pipe.js";

export type NativeQuestion = {
  trajectoryId: string;
  stepIndex: number;
  fingerprint: string;
  questions: HostQuestion[];
};

export type QuestionTarget = Omit<NativeQuestion, "questions">;
type Entry = {
  question: string;
  options?: { id: string; text: string }[];
  isMultiSelect?: boolean;
};
type Waiting = {
  stepIndex: number;
  step: {
    type: string;
    status: string;
    metadata?: {
      toolCall?: { name?: string };
      sourceTrajectoryStepInfo?: { cascadeId: string; trajectoryId: string; stepIndex: number };
    };
    requestedInteraction?: { askQuestion?: { questions?: Entry[] } };
  };
};
type Summary = {
  trajectoryId: string;
  status: string;
  killed?: boolean;
  stepCount: number;
  lastUserInputStepIndex?: number;
  trajectoryMetadata?: { rootConversationId?: string; parentConversationId?: string };
  waitingSteps?: Waiting[];
};

export function isQuestionTool(name: string): boolean {
  return name === "ask_question" || name === "default_api:ask_question";
}

function text(value: unknown) {
  return typeof value === "string" && value.trim().length > 0;
}

// Keep only the fields defined by Desktop's AskQuestionEntry. A choice is
// identified by its label in Codex and by its ID in the native interaction.
function parse(entry: Entry): Entry | undefined {
  if (!text(entry?.question)) return;
  const { question, options, isMultiSelect } = entry;
  if (isMultiSelect !== undefined && typeof isMultiSelect !== "boolean") return;
  if (
    options !== undefined &&
    (!Array.isArray(options) ||
      !options.every((o) => text(o?.id) && text(o.text)) ||
      new Set(options.map((o) => o.id)).size !== options.length ||
      new Set(options.map((o) => o.text)).size !== options.length)
  )
    return;
  return {
    question,
    ...(options?.length ? { options: options.map(({ id, text }) => ({ id, text })) } : {}),
    ...(isMultiSelect ? { isMultiSelect } : {}),
  };
}

function project(entry: Entry, index: number): HostQuestion {
  const common = { id: "q" + (index + 1), prompt: entry.question, optional: true };
  if (!entry.options) return { ...common, type: "text", multiline: true, secret: false };
  return {
    ...common,
    type: "choice",
    multiple: !!entry.isMultiSelect,
    allowOther: true,
    options: entry.options.map(({ text }) => ({ label: text, value: text })),
  };
}

// Only the Hub's live interaction authorizes a response. Planner arguments
// and the visible transcript can outlive the waiting step.
export async function liveInvocation(hub: HubCall, cascadeId: string, inputStep: number) {
  const reply = (await hub("GetAllCascadeTrajectories", { excludeSubtrajectories: true })) as {
    trajectorySummaries?: Record<string, Summary>;
  };
  const row = reply?.trajectorySummaries?.[cascadeId];
  if (
    row?.status !== "CASCADE_RUN_STATUS_RUNNING" ||
    row.killed ||
    !isId(row.trajectoryId) ||
    row.trajectoryMetadata?.rootConversationId !== cascadeId ||
    row.trajectoryMetadata.parentConversationId ||
    (row.lastUserInputStepIndex ?? 0) !== inputStep ||
    !Number.isSafeInteger(row.stepCount) ||
    row.stepCount <= inputStep
  )
    return;
  return row;
}

function waitingForm(row: Summary, cascadeId: string, inputStep: number) {
  if (!Array.isArray(row.waitingSteps)) return;
  const { trajectoryId } = row;
  for (const waiting of row.waitingSteps) {
    const step = waiting?.step;
    const stepIndex = waiting?.stepIndex;
    const source = step?.metadata?.sourceTrajectoryStepInfo;
    const raw = step?.requestedInteraction?.askQuestion?.questions;
    if (
      step?.status !== "CORTEX_STEP_STATUS_WAITING" ||
      (step.type !== "CORTEX_STEP_TYPE_GENERIC" && step.type !== "CORTEX_STEP_TYPE_ASK_QUESTION") ||
      !isQuestionTool(step.metadata?.toolCall?.name ?? "") ||
      !Number.isSafeInteger(stepIndex) ||
      stepIndex <= inputStep ||
      stepIndex >= row.stepCount ||
      source?.cascadeId !== cascadeId ||
      source.trajectoryId !== trajectoryId ||
      source.stepIndex !== stepIndex ||
      !Array.isArray(raw) ||
      !raw.length
    )
      continue;
    const entries = raw.map(parse);
    if (!entries.every((entry) => entry !== undefined)) continue;
    const fingerprint = createHash("sha256").update(JSON.stringify(entries)).digest("hex");
    return { trajectoryId, stepIndex, fingerprint, entries };
  }
}

export function matchesQuestion(
  row: Summary,
  cascadeId: string,
  inputStep: number,
  expected: QuestionTarget,
) {
  const form = waitingForm(row, cascadeId, inputStep);
  return (
    !!form &&
    form.trajectoryId === expected.trajectoryId &&
    form.stepIndex === expected.stepIndex &&
    form.fingerprint === expected.fingerprint
  );
}

async function current(hub: HubCall, cascadeId: string, inputStep: number) {
  const row = await liveInvocation(hub, cascadeId, inputStep);
  if (row) return waitingForm(row, cascadeId, inputStep);
}

export async function readQuestion(
  hub: HubCall,
  cascadeId: string,
  inputStep: number,
): Promise<NativeQuestion | undefined> {
  const form = await current(hub, cascadeId, inputStep);
  if (!form) return;
  const { entries, ...target } = form;
  return { ...target, questions: entries.map(project) };
}

function answer(entry: Entry, values: string[]) {
  if (
    !Array.isArray(values) ||
    !values.every(text) ||
    new Set(values).size !== values.length ||
    ((!entry.options || !entry.isMultiSelect) && values.length > 1)
  )
    throw failure("invalidRequest");
  const ids = new Map(entry.options?.map(({ id, text }) => [text, id]));
  const selectedOptionIds: string[] = [];
  const writeIns: string[] = [];
  for (const value of values) {
    const id = ids.get(value);
    if (id) selectedOptionIds.push(id);
    else writeIns.push(value);
  }
  return {
    ...entry,
    selectedOptionIds,
    writeInResponse: writeIns.join("\n"),
    skipped: !values.length,
  };
}

export async function answerQuestion(
  hub: HubCall,
  cascadeId: string,
  inputStep: number,
  expected: QuestionTarget,
  response: HostQuestionResponse,
  closed: () => boolean,
  stillCurrent?: () => Promise<boolean>,
): Promise<void> {
  const form = await current(hub, cascadeId, inputStep);
  if (
    !form ||
    form.trajectoryId !== expected?.trajectoryId ||
    form.stepIndex !== expected.stepIndex ||
    form.fingerprint !== expected.fingerprint
  )
    throw failure("invalidState");
  const { trajectoryId, stepIndex, entries } = form;
  const { answers, cancelled = false } = response ?? {};
  const ids = entries.map((_, index) => "q" + (index + 1));
  if (
    response?.type !== "question" ||
    typeof cancelled !== "boolean" ||
    !answers ||
    typeof answers !== "object" ||
    Array.isArray(answers) ||
    Object.keys(answers).some((id) => cancelled || !ids.includes(id))
  )
    throw failure("invalidRequest");
  const responses = cancelled
    ? []
    : entries.map((entry, index) => {
        const id = ids[index]!;
        return answer(entry, Object.hasOwn(answers, id) ? answers[id]! : []);
      });
  if ((stillCurrent && !(await stillCurrent())) || closed()) throw failure("invalidState");
  const reply = await hub("HandleCascadeUserInteraction", {
    cascadeId,
    interaction: { trajectoryId, stepIndex, askQuestion: { responses, cancelled } },
  });
  if (!reply || typeof reply !== "object" || Array.isArray(reply) || "error" in reply)
    throw failure("protocolError");
}
